import type { BinaryOperator } from './ast'
import type { ColumnType, Span, Table, Value } from './types'

/**
 * A column flowing between plan operators. `id` is unique within a plan and is what
 * bound expressions reference, so operators can be reordered or pruned without
 * rewriting positional indexes.
 */
export interface Column {
  id: string
  name: string
  /** Table alias the column came from, used for display and qualified lookups. */
  qualifier: string | null
  type: ColumnType
}

export type AggregateFn = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX'

export type BoundExpr =
  | { kind: 'literal'; value: Value; type: ColumnType }
  | { kind: 'column'; id: string; label: string; type: ColumnType; span?: Span }
  | { kind: 'unary'; op: '-' | 'NOT'; operand: BoundExpr; type: ColumnType; span?: Span }
  | { kind: 'binary'; op: BinaryOperator; left: BoundExpr; right: BoundExpr; type: ColumnType; span?: Span }
  | { kind: 'isNull'; operand: BoundExpr; negated: boolean; type: 'boolean' }
  | { kind: 'like'; operand: BoundExpr; pattern: BoundExpr; negated: boolean; caseInsensitive: boolean; type: 'boolean' }
  | { kind: 'in'; operand: BoundExpr; list: BoundExpr[]; negated: boolean; type: 'boolean' }
  | { kind: 'between'; operand: BoundExpr; low: BoundExpr; high: BoundExpr; negated: boolean; type: 'boolean' }
  | { kind: 'case'; operand: BoundExpr | null; whens: { when: BoundExpr; then: BoundExpr }[]; else: BoundExpr | null; type: ColumnType }
  | { kind: 'call'; name: string; args: BoundExpr[]; type: ColumnType; span?: Span }
  | { kind: 'aggregate'; fn: AggregateFn; arg: BoundExpr | null; distinct: boolean; type: ColumnType; span?: Span }
  /** Inside a subquery: the value of an enclosing query's column for the current run. */
  | { kind: 'param'; index: number; label: string; type: ColumnType }
  | SubqueryExpr

export interface SubqueryExpr {
  kind: 'subquery'
  mode: 'scalar' | 'exists' | 'in'
  /** Position of the subquery in the statement, shown in EXPLAIN. */
  number: number
  plan: PlanNode
  /** Left side of `IN`. */
  operand: BoundExpr | null
  /** Values the subquery reads from the enclosing query, one per `param` index. */
  args: BoundExpr[]
  negated: boolean
  type: ColumnType
  span?: Span
}

export interface NamedExpr {
  expr: BoundExpr
  column: Column
}

export interface AggregateSpec {
  fn: AggregateFn
  arg: BoundExpr | null
  distinct: boolean
  column: Column
  span?: Span
}

export interface SortKey {
  expr: BoundExpr
  desc: boolean
  nullsFirst: boolean
}

export type PlanNode =
  | {
      kind: 'Scan'
      table: Table
      alias: string
      /** Every column of the table, in storage order. */
      tableColumns: Column[]
      /** Columns actually emitted (after projection pruning). */
      columns: Column[]
      filter: BoundExpr | null
    }
  | { kind: 'Values' }
  /** A subquery or CTE in FROM: exposes columns of its input under the alias. */
  | {
      kind: 'Derived'
      input: PlanNode
      alias: string
      /** CTE name, when the alias refers to one. */
      cte: string | null
      columns: Column[]
      /** Ids of the input columns, parallel to `columns`. */
      from: string[]
    }
  | { kind: 'Filter'; input: PlanNode; predicate: BoundExpr }
  | { kind: 'Project'; input: PlanNode; exprs: NamedExpr[] }
  | {
      kind: 'Join'
      joinType: 'inner' | 'left' | 'cross'
      left: PlanNode
      right: PlanNode
      leftKeys: BoundExpr[]
      rightKeys: BoundExpr[]
      residual: BoundExpr | null
    }
  | { kind: 'Aggregate'; input: PlanNode; groups: NamedExpr[]; aggregates: AggregateSpec[] }
  | { kind: 'Sort'; input: PlanNode; keys: SortKey[] }
  | { kind: 'Distinct'; input: PlanNode }
  | { kind: 'Limit'; input: PlanNode; limit: number | null; offset: number }

export function schemaOf(node: PlanNode): Column[] {
  switch (node.kind) {
    case 'Scan':
    case 'Derived':
      return node.columns
    case 'Values':
      return []
    case 'Project':
      return node.exprs.map((e) => e.column)
    case 'Join':
      return [...schemaOf(node.left), ...schemaOf(node.right)]
    case 'Aggregate':
      return [...node.groups.map((g) => g.column), ...node.aggregates.map((a) => a.column)]
    case 'Filter':
    case 'Sort':
    case 'Distinct':
    case 'Limit':
      return schemaOf(node.input)
  }
}

export function childrenOf(node: PlanNode): PlanNode[] {
  switch (node.kind) {
    case 'Scan':
    case 'Values':
      return []
    case 'Join':
      return [node.left, node.right]
    default:
      return [node.input]
  }
}

export function subExpressions(expr: BoundExpr): BoundExpr[] {
  switch (expr.kind) {
    case 'literal':
    case 'column':
    case 'param':
      return []
    case 'subquery':
      return [...(expr.operand ? [expr.operand] : []), ...expr.args]
    case 'unary':
    case 'isNull':
      return [expr.operand]
    case 'binary':
      return [expr.left, expr.right]
    case 'like':
      return [expr.operand, expr.pattern]
    case 'in':
      return [expr.operand, ...expr.list]
    case 'between':
      return [expr.operand, expr.low, expr.high]
    case 'case':
      return [
        ...(expr.operand ? [expr.operand] : []),
        ...expr.whens.flatMap((w) => [w.when, w.then]),
        ...(expr.else ? [expr.else] : []),
      ]
    case 'call':
      return expr.args
    case 'aggregate':
      return expr.arg ? [expr.arg] : []
  }
}

/** Rebuilds an expression bottom-up, letting `fn` replace any node. */
export function mapExpr(expr: BoundExpr, fn: (e: BoundExpr) => BoundExpr | undefined): BoundExpr {
  const replaced = fn(expr)
  if (replaced) return replaced
  const m = (e: BoundExpr) => mapExpr(e, fn)
  switch (expr.kind) {
    case 'literal':
    case 'column':
    case 'param':
      return expr
    case 'subquery':
      return { ...expr, operand: expr.operand ? m(expr.operand) : null, args: expr.args.map(m) }
    case 'unary':
      return { ...expr, operand: m(expr.operand) }
    case 'isNull':
      return { ...expr, operand: m(expr.operand) }
    case 'binary':
      return { ...expr, left: m(expr.left), right: m(expr.right) }
    case 'like':
      return { ...expr, operand: m(expr.operand), pattern: m(expr.pattern) }
    case 'in':
      return { ...expr, operand: m(expr.operand), list: expr.list.map(m) }
    case 'between':
      return { ...expr, operand: m(expr.operand), low: m(expr.low), high: m(expr.high) }
    case 'case':
      return {
        ...expr,
        operand: expr.operand ? m(expr.operand) : null,
        whens: expr.whens.map((w) => ({ when: m(w.when), then: m(w.then) })),
        else: expr.else ? m(expr.else) : null,
      }
    case 'call':
      return { ...expr, args: expr.args.map(m) }
    case 'aggregate':
      return { ...expr, arg: expr.arg ? m(expr.arg) : null }
  }
}

/** Copy of `expr` with its direct children (in `subExpressions` order) replaced. */
export function withChildren(expr: BoundExpr, children: BoundExpr[]): BoundExpr {
  let i = 0
  return mapExpr(expr, (sub) => (sub === expr ? undefined : children[i++]))
}

export function columnRefs(expr: BoundExpr, into: Set<string> = new Set()): Set<string> {
  if (expr.kind === 'column') into.add(expr.id)
  for (const child of subExpressions(expr)) columnRefs(child, into)
  return into
}

export function containsAggregate(expr: BoundExpr): boolean {
  return expr.kind === 'aggregate' || subExpressions(expr).some(containsAggregate)
}

/** Canonical key: two expressions with the same key compute the same value. */
export function exprKey(expr: BoundExpr): string {
  switch (expr.kind) {
    case 'literal':
      return `lit(${JSON.stringify(expr.value)})`
    case 'column':
      return `col(${expr.id})`
    case 'param':
      return `param(${expr.index})`
    case 'subquery':
      return `sub(${expr.number},${expr.mode},${expr.negated},${subExpressions(expr).map(exprKey).join(',')})`
    case 'aggregate':
      return `agg(${expr.fn},${expr.distinct},${expr.arg ? exprKey(expr.arg) : '*'})`
    case 'call':
      return `call(${expr.name},${expr.args.map(exprKey).join(',')})`
    case 'unary':
    case 'binary':
      return `${expr.kind}(${expr.op},${subExpressions(expr).map(exprKey).join(',')})`
    case 'like':
      return `like(${expr.negated},${expr.caseInsensitive},${subExpressions(expr).map(exprKey).join(',')})`
    case 'in':
    case 'between':
    case 'isNull':
      return `${expr.kind}(${expr.negated},${subExpressions(expr).map(exprKey).join(',')})`
    case 'case':
      return `case(${expr.operand ? exprKey(expr.operand) : ''};${expr.whens
        .map((w) => `${exprKey(w.when)}=>${exprKey(w.then)}`)
        .join(';')};${expr.else ? exprKey(expr.else) : ''})`
  }
}

const PRECEDENCE: Record<string, number> = {
  OR: 1, AND: 2, '=': 4, '<>': 4, '<': 4, '<=': 4, '>': 4, '>=': 4,
  '+': 5, '-': 5, '||': 5, '*': 6, '/': 6, '%': 6,
}

export function formatValue(value: Value): string {
  if (value === null) return 'NULL'
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  return String(value)
}

/** Renders a bound expression back to readable SQL (used in EXPLAIN and column names). */
export function exprToString(expr: BoundExpr, parentPrecedence = 0): string {
  const wrap = (text: string, precedence: number) => (precedence < parentPrecedence ? `(${text})` : text)
  switch (expr.kind) {
    case 'literal':
      return formatValue(expr.value)
    case 'column':
    case 'param':
      return expr.label
    case 'subquery': {
      const inner = `(subquery ${expr.number})`
      if (expr.mode === 'scalar') return inner
      if (expr.mode === 'exists') return `EXISTS ${inner}`
      return wrap(`${exprToString(expr.operand as BoundExpr, 5)} ${expr.negated ? 'NOT ' : ''}IN ${inner}`, 4)
    }
    case 'unary':
      return expr.op === 'NOT'
        ? wrap(`NOT ${exprToString(expr.operand, 3)}`, 3)
        : `-${exprToString(expr.operand, 7)}`
    case 'binary': {
      const p = PRECEDENCE[expr.op] ?? 0
      return wrap(`${exprToString(expr.left, p)} ${expr.op} ${exprToString(expr.right, p + 1)}`, p)
    }
    case 'isNull':
      return wrap(`${exprToString(expr.operand, 5)} IS ${expr.negated ? 'NOT ' : ''}NULL`, 4)
    case 'like':
      return wrap(
        `${exprToString(expr.operand, 5)} ${expr.negated ? 'NOT ' : ''}${expr.caseInsensitive ? 'ILIKE' : 'LIKE'} ${exprToString(expr.pattern, 5)}`,
        4,
      )
    case 'in':
      return wrap(`${exprToString(expr.operand, 5)} ${expr.negated ? 'NOT ' : ''}IN (${expr.list.map((e) => exprToString(e)).join(', ')})`, 4)
    case 'between':
      return wrap(
        `${exprToString(expr.operand, 5)} ${expr.negated ? 'NOT ' : ''}BETWEEN ${exprToString(expr.low, 5)} AND ${exprToString(expr.high, 5)}`,
        4,
      )
    case 'case': {
      const parts = ['CASE']
      if (expr.operand) parts.push(exprToString(expr.operand))
      for (const w of expr.whens) parts.push(`WHEN ${exprToString(w.when)} THEN ${exprToString(w.then)}`)
      if (expr.else) parts.push(`ELSE ${exprToString(expr.else)}`)
      parts.push('END')
      return parts.join(' ')
    }
    case 'call':
      return `${expr.name}(${expr.args.map((a) => exprToString(a)).join(', ')})`
    case 'aggregate':
      return `${expr.fn}(${expr.distinct ? 'DISTINCT ' : ''}${expr.arg ? exprToString(expr.arg) : '*'})`
  }
}

export function conjuncts(expr: BoundExpr | null): BoundExpr[] {
  if (!expr) return []
  if (expr.kind === 'binary' && expr.op === 'AND') return [...conjuncts(expr.left), ...conjuncts(expr.right)]
  return [expr]
}

export function andAll(exprs: BoundExpr[]): BoundExpr | null {
  if (exprs.length === 0) return null
  return exprs.reduce((acc, e) => ({ kind: 'binary', op: 'AND', left: acc, right: e, type: 'boolean' }))
}

/** The expressions an operator evaluates itself. */
export function exprsOf(node: PlanNode): BoundExpr[] {
  switch (node.kind) {
    case 'Scan':
      return node.filter ? [node.filter] : []
    case 'Filter':
      return [node.predicate]
    case 'Project':
      return node.exprs.map((e) => e.expr)
    case 'Join':
      return [...node.leftKeys, ...node.rightKeys, ...(node.residual ? [node.residual] : [])]
    case 'Aggregate':
      return [...node.groups.map((g) => g.expr), ...node.aggregates.flatMap((a) => (a.arg ? [a.arg] : []))]
    case 'Sort':
      return node.keys.map((k) => k.expr)
    default:
      return []
  }
}

/** Copy of the operator tree with every expression passed through `fn`. */
export function mapPlanExprs(node: PlanNode, fn: (e: BoundExpr) => BoundExpr): PlanNode {
  const visit = (n: PlanNode) => mapPlanExprs(n, fn)
  switch (node.kind) {
    case 'Values':
      return node
    case 'Scan':
      return node.filter ? { ...node, filter: fn(node.filter) } : node
    case 'Filter':
      return { ...node, input: visit(node.input), predicate: fn(node.predicate) }
    case 'Project':
      return { ...node, input: visit(node.input), exprs: node.exprs.map((e) => ({ ...e, expr: fn(e.expr) })) }
    case 'Join':
      return {
        ...node,
        left: visit(node.left),
        right: visit(node.right),
        leftKeys: node.leftKeys.map(fn),
        rightKeys: node.rightKeys.map(fn),
        residual: node.residual ? fn(node.residual) : null,
      }
    case 'Aggregate':
      return {
        ...node,
        input: visit(node.input),
        groups: node.groups.map((g) => ({ ...g, expr: fn(g.expr) })),
        aggregates: node.aggregates.map((a) => ({ ...a, arg: a.arg ? fn(a.arg) : null })),
      }
    case 'Sort':
      return { ...node, input: visit(node.input), keys: node.keys.map((k) => ({ ...k, expr: fn(k.expr) })) }
    case 'Derived':
    case 'Distinct':
    case 'Limit':
      return { ...node, input: visit(node.input) }
  }
}

/** Subquery expressions evaluated by an operator, outermost first. */
export function subqueriesOf(node: PlanNode): SubqueryExpr[] {
  const found = new Map<number, SubqueryExpr>()
  const visit = (e: BoundExpr) => {
    if (e.kind === 'subquery') found.set(e.number, e)
    subExpressions(e).forEach(visit)
  }
  exprsOf(node).forEach(visit)
  return [...found.values()]
}

/**
 * A scan filter of the form `column = <outer value>`, which the executor answers from a
 * hash index instead of reading the whole table on every run of a correlated subquery.
 */
export function indexLookup(node: Extract<PlanNode, { kind: 'Scan' }>): { column: number; key: BoundExpr; label: string } | null {
  for (const c of conjuncts(node.filter)) {
    if (c.kind !== 'binary' || c.op !== '=') continue
    for (const [side, other] of [[c.left, c.right], [c.right, c.left]] as const) {
      if (side.kind !== 'column' || other.kind !== 'param') continue
      const column = node.tableColumns.findIndex((t) => t.id === side.id)
      if (column !== -1) return { column, key: other, label: `${side.label} = ${other.label}` }
    }
  }
  return null
}
