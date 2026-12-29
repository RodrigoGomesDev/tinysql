import { sqlError, type ErrorParamsByCode } from './errors'
import { callScalar, SCALAR_FUNCTIONS } from './functions'
import type { BoundExpr, Column, SubqueryExpr } from './plan'
import type { Row, Span, Value } from './types'
import { compareValues, displayValue, toNumber } from './values'

export type Evaluator = (row: Row) => Value

/** What an expression may need from the run it belongs to. Absent while folding constants. */
export interface EvalContext {
  source: string | undefined
  /** Values of the enclosing queries' columns, inside a subquery. */
  params: Row
  subquery(expr: SubqueryExpr, args: Row, operand: Value): Value
}

type RuntimeFail = <C extends 'negate_non_numeric' | 'operator_not_numeric'>(
  code: C,
  params: ErrorParamsByCode[C],
  span?: Span,
) => never

/**
 * Compiles a bound expression into a closure over a fixed input schema. Column ids are
 * resolved to positional indexes once, so per-row evaluation does no lookups.
 */
export function compileExpr(expr: BoundExpr, schema: readonly Column[], context?: EvalContext): Evaluator {
  const source = context?.source
  const fail: RuntimeFail = (code, params, span) => {
    throw sqlError('runtime', code, params, span, source)
  }
  const compile = (e: BoundExpr): Evaluator => {
    switch (e.kind) {
      case 'literal': {
        const value = e.value
        return () => value
      }
      case 'column': {
        const index = schema.findIndex((c) => c.id === e.id)
        if (index === -1) throw new Error(`Internal error: column ${e.label} (${e.id}) is not available here`)
        return (row) => row[index] ?? null
      }
      case 'unary': {
        const operand = compile(e.operand)
        if (e.op === 'NOT') {
          return (row) => {
            const v = operand(row)
            return v === null ? null : !truthy(v)
          }
        }
        return (row) => {
          const v = operand(row)
          if (v === null) return null
          const n = toNumber(v)
          if (n === undefined) return fail('negate_non_numeric', { value: displayValue(v) }, e.span)
          return -n
        }
      }
      case 'binary':
        return compileBinary(e, compile(e.left), compile(e.right), fail)
      case 'isNull': {
        const operand = compile(e.operand)
        return (row) => (operand(row) === null) !== e.negated
      }
      case 'like': {
        const operand = compile(e.operand)
        const pattern = compile(e.pattern)
        const cache = new Map<string, RegExp>()
        return (row) => {
          const v = operand(row)
          const p = pattern(row)
          if (v === null || p === null) return null
          const ps = displayValue(p)
          let re = cache.get(ps)
          if (!re) {
            re = likeToRegExp(ps, e.caseInsensitive)
            cache.set(ps, re)
          }
          return re.test(displayValue(v)) !== e.negated
        }
      }
      case 'in': {
        const operand = compile(e.operand)
        const list = e.list.map(compile)
        return (row) => {
          const v = operand(row)
          if (v === null) return null
          let sawNull = false
          for (const item of list) {
            const x = item(row)
            if (x === null) sawNull = true
            else if (compareValues(v, x) === 0) return !e.negated
          }
          return sawNull ? null : e.negated
        }
      }
      case 'between': {
        const operand = compile(e.operand)
        const low = compile(e.low)
        const high = compile(e.high)
        return (row) => {
          const v = operand(row)
          const lo = low(row)
          const hi = high(row)
          // `v >= lo AND v <= hi` in three-valued logic: one failing bound decides it.
          const above = v === null || lo === null ? null : compareValues(v, lo) >= 0
          const below = v === null || hi === null ? null : compareValues(v, hi) <= 0
          if (above === false || below === false) return e.negated
          return above === null || below === null ? null : !e.negated
        }
      }
      case 'case': {
        const operand = e.operand ? compile(e.operand) : null
        const whens = e.whens.map((w) => ({ when: compile(w.when), then: compile(w.then) }))
        const otherwise = e.else ? compile(e.else) : () => null
        return (row) => {
          const subject = operand ? operand(row) : null
          for (const w of whens) {
            const cond = w.when(row)
            const matched = operand
              ? subject !== null && cond !== null && compareValues(subject, cond) === 0
              : cond !== null && truthy(cond)
            if (matched) return w.then(row)
          }
          return otherwise(row)
        }
      }
      case 'call': {
        const fn = SCALAR_FUNCTIONS[e.name]
        if (!fn) throw new Error(`Internal error: unknown function ${e.name}`)
        const args = e.args.map(compile)
        return (row) =>
          callScalar(
            fn,
            args.map((a) => a(row)),
            e.span,
            source,
          )
      }
      case 'param': {
        const value = context?.params[e.index] ?? null
        return () => value
      }
      case 'subquery': {
        if (!context) throw new Error('Internal error: subquery evaluated outside a run')
        const args = e.args.map(compile)
        const operand = e.operand ? compile(e.operand) : null
        return (row) =>
          context.subquery(
            e,
            args.map((a) => a(row)),
            operand ? operand(row) : null,
          )
      }
      case 'aggregate':
        throw new Error('Internal error: aggregate expression reached the scalar evaluator')
    }
  }
  return compile(expr)
}

/** SQL truthiness for WHERE/HAVING/CASE: only TRUE passes (NULL and FALSE do not). */
export function truthy(value: Value): boolean {
  if (value === null) return false
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  const n = toNumber(value)
  return n !== undefined ? n !== 0 : value.length > 0
}

function compileBinary(
  e: Extract<BoundExpr, { kind: 'binary' }>,
  left: Evaluator,
  right: Evaluator,
  fail: RuntimeFail,
): Evaluator {
  switch (e.op) {
    case 'AND':
      return (row) => {
        const l = left(row)
        if (l !== null && !truthy(l)) return false
        const r = right(row)
        if (r !== null && !truthy(r)) return false
        return l === null || r === null ? null : true
      }
    case 'OR':
      return (row) => {
        const l = left(row)
        if (l !== null && truthy(l)) return true
        const r = right(row)
        if (r !== null && truthy(r)) return true
        return l === null || r === null ? null : false
      }
    case '=':
    case '<>':
    case '<':
    case '<=':
    case '>':
    case '>=': {
      const test = COMPARATORS[e.op]
      return (row) => {
        const l = left(row)
        const r = right(row)
        if (l === null || r === null) return null
        return test(compareValues(l, r))
      }
    }
    case '||':
      return (row) => {
        const l = left(row)
        const r = right(row)
        if (l === null || r === null) return null
        return displayValue(l) + displayValue(r)
      }
    case '+':
    case '-':
    case '*':
    case '/':
    case '%': {
      const op = e.op
      return (row) => {
        const l = left(row)
        const r = right(row)
        if (l === null || r === null) return null
        const x = toNumber(l)
        const y = toNumber(r)
        if (x === undefined || y === undefined) {
          const bad = x === undefined ? l : r
          return fail('operator_not_numeric', { operator: op, value: displayValue(bad) }, e.span)
        }
        switch (op) {
          case '+':
            return x + y
          case '-':
            return x - y
          case '*':
            return x * y
          case '/':
            return y === 0 ? null : x / y
          case '%':
            return y === 0 ? null : x % y
        }
      }
    }
  }
}

const COMPARATORS: Record<'=' | '<>' | '<' | '<=' | '>' | '>=', (c: number) => boolean> = {
  '=': (c) => c === 0,
  '<>': (c) => c !== 0,
  '<': (c) => c < 0,
  '<=': (c) => c <= 0,
  '>': (c) => c > 0,
  '>=': (c) => c >= 0,
}

export function likeToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
  let re = '^'
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charAt(i)
    if (c === '\\' && i + 1 < pattern.length) {
      re += escapeRegExp(pattern.charAt(++i))
    } else if (c === '%') re += '[\\s\\S]*'
    else if (c === '_') re += '[\\s\\S]'
    else re += escapeRegExp(c)
  }
  return new RegExp(`${re}$`, caseInsensitive ? 'iu' : 'u')
}

function escapeRegExp(c: string): string {
  return c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}
