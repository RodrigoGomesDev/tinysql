import { sqlError, type ErrorCode, type ErrorParamsByCode } from './errors'
import type { ColumnType, Span, Value } from './types'
import { compareValues, displayValue, toNumber, unifyTypes } from './values'

export interface ScalarFunction {
  minArgs: number
  maxArgs: number
  returnType: (argTypes: ColumnType[]) => ColumnType
  /** Most functions return NULL when any argument is NULL; COALESCE opts out. */
  nullPropagating: boolean
  impl: (args: Value[], fail: Fail) => Value
}

/** Raises a runtime error from inside a function implementation. */
export type Fail = <C extends ErrorCode>(code: C, params: ErrorParamsByCode[C]) => never

const text = (v: Value): string => (typeof v === 'string' ? v : displayValue(v))

function numeric(name: string, v: Value, fail: Fail): number {
  const n = toNumber(v)
  if (n === undefined) fail('function_not_numeric', { name, value: text(v) })
  return n
}

function integerArg(name: string, v: Value, fail: Fail): number {
  const n = numeric(name, v, fail)
  if (!Number.isInteger(n)) fail('function_not_integer', { name, value: n })
  return n
}

export const SCALAR_FUNCTIONS: Record<string, ScalarFunction> = {
  LOWER: {
    minArgs: 1, maxArgs: 1, nullPropagating: true,
    returnType: () => 'text',
    impl: ([v]) => text(v ?? null).toLowerCase(),
  },
  UPPER: {
    minArgs: 1, maxArgs: 1, nullPropagating: true,
    returnType: () => 'text',
    impl: ([v]) => text(v ?? null).toUpperCase(),
  },
  TRIM: {
    minArgs: 1, maxArgs: 1, nullPropagating: true,
    returnType: () => 'text',
    impl: ([v]) => text(v ?? null).trim(),
  },
  LENGTH: {
    minArgs: 1, maxArgs: 1, nullPropagating: true,
    returnType: () => 'integer',
    impl: ([v]) => [...text(v ?? null)].length,
  },
  ABS: {
    minArgs: 1, maxArgs: 1, nullPropagating: true,
    returnType: ([t]) => (t === 'integer' ? 'integer' : 'float'),
    impl: ([v], fail) => Math.abs(numeric('ABS', v ?? null, fail)),
  },
  ROUND: {
    minArgs: 1, maxArgs: 2, nullPropagating: true,
    returnType: ([t, digits]) => (digits === undefined && t === 'integer' ? 'integer' : 'float'),
    impl: ([v, d], fail) => {
      const n = numeric('ROUND', v ?? null, fail)
      const digits = d === undefined ? 0 : integerArg('ROUND', d, fail)
      // Shift via the decimal string so 1.005 rounds to 1.01 (binary floating point would give 1.00),
      // and round half away from zero like most SQL engines.
      const shifted = Number(`${Math.abs(n)}e${digits}`)
      const rounded = Number.isFinite(shifted)
        ? Number(`${Math.round(shifted)}e${-digits}`)
        : Math.round(Math.abs(n) * 10 ** digits) / 10 ** digits
      // More digits than a double can hold: the value is already exact.
      return Number.isFinite(rounded) ? Math.sign(n) * rounded : n
    },
  },
  SUBSTR: {
    minArgs: 2, maxArgs: 3, nullPropagating: true,
    returnType: () => 'text',
    impl: ([v, s, l], fail) => {
      const chars = [...text(v ?? null)]
      const start = integerArg('SUBSTR', s ?? null, fail)
      const from = Math.max(start - 1, 0)
      if (l === undefined) return chars.slice(from).join('')
      const length = integerArg('SUBSTR', l, fail)
      if (length < 0) fail('substr_negative_length', {})
      // SQL semantics: positions before 1 still consume length.
      const end = start - 1 + length
      return end <= from ? '' : chars.slice(from, end).join('')
    },
  },
  COALESCE: {
    minArgs: 1, maxArgs: Infinity, nullPropagating: false,
    returnType: unifyTypes,
    impl: (args) => args.find((a) => a !== null) ?? null,
  },
  NULLIF: {
    minArgs: 2, maxArgs: 2, nullPropagating: false,
    returnType: ([t]) => t ?? 'null',
    impl: ([a = null, b = null]) => (a !== null && b !== null && compareValues(a, b) === 0 ? null : a),
  },
}

export const AGGREGATE_FUNCTIONS = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'])

export function callScalar(fn: ScalarFunction, args: Value[], span?: Span, source?: string): Value {
  if (fn.nullPropagating && args.some((a) => a === null)) return null
  return fn.impl(args, (code, params) => {
    throw sqlError('runtime', code, params, span, source)
  })
}
