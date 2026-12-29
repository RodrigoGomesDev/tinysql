import type { Expr, SelectItem, SelectStatement, TableRef } from './ast'
import { sqlError, type ErrorCode, type ErrorParamsByCode, type SqlError } from './errors'
import { AGGREGATE_FUNCTIONS, SCALAR_FUNCTIONS } from './functions'
import {
  conjuncts,
  andAll,
  columnRefs,
  containsAggregate,
  exprKey,
  exprToString,
  mapExpr,
  schemaOf,
  type AggregateFn,
  type AggregateSpec,
  type BoundExpr,
  type Column,
  type NamedExpr,
  type PlanNode,
  type SortKey,
} from './plan'
import { closestMatch } from './suggest'
import type { ColumnType, Span, Table } from './types'
import { isNumericType, unifyTypes } from './values'

export interface Catalog {
  getTable(name: string): Table | undefined
  tableNames(): string[]
}

export interface LogicalPlan {
  root: PlanNode
  columns: Column[]
}

interface BindContext {
  scope: Column[]
  /** Clause name used in error messages, e.g. "WHERE". */
  clause: string
  allowAggregates: boolean
  /** Select aliases visible to the clause when no input column has the name. */
  aliases?: Map<string, BoundExpr>
}

/** Translates a parsed SELECT into a tree of logical operators with every name resolved. */
export function planSelect(stmt: SelectStatement, catalog: Catalog, source: string): LogicalPlan {
  return new Planner(catalog, source).plan(stmt)
}

class Planner {
  private nextId = 0
  private readonly catalog: Catalog
  private readonly source: string

  constructor(catalog: Catalog, source: string) {
    this.catalog = catalog
    this.source = source
  }

  plan(stmt: SelectStatement): LogicalPlan {
    let node = this.planFrom(stmt)
    const scope = schemaOf(node)

    if (stmt.where) {
      const predicate = this.bind(stmt.where, { scope, clause: 'WHERE', allowAggregates: false })
      node = { kind: 'Filter', input: node, predicate }
    }

    const items = this.bindSelectItems(stmt.items, scope)
    const aggCtx: BindContext = { scope, clause: 'HAVING', allowAggregates: true }
    const aliases = new Map(items.flatMap((i) => (i.alias === null ? [] : [[i.alias.toLowerCase(), i.expr] as const])))
    let having = stmt.having ? this.bind(stmt.having, { ...aggCtx, aliases }) : null

    // ORDER BY may name output aliases/positions, or arbitrary expressions over the input.
    type PendingKey = { output: number } | { expr: BoundExpr }
    const pendingKeys: { key: PendingKey; desc: boolean; nullsFirst: boolean | null }[] = stmt.orderBy.map((item) => {
      const output = this.matchOutput(item.expr, items)
      const key: PendingKey =
        output !== undefined ? { output } : { expr: this.bind(item.expr, { ...aggCtx, clause: 'ORDER BY' }) }
      return { key, desc: item.desc, nullsFirst: item.nullsFirst }
    })

    const aggregating =
      stmt.groupBy.length > 0 ||
      having !== null ||
      items.some((i) => containsAggregate(i.expr)) ||
      pendingKeys.some((k) => 'expr' in k.key && containsAggregate(k.key.expr))

    if (aggregating) {
      const groups = stmt.groupBy.map((g) => this.bindGroupExpr(g, items, scope))
      const groupSpecs: NamedExpr[] = groups.map((expr) => ({
        expr,
        column:
          expr.kind === 'column'
            ? { ...(scope.find((c) => c.id === expr.id) as Column) }
            : this.newColumn(exprToString(expr), expr.type),
      }))
      const aggregates: AggregateSpec[] = []
      const collect = (e: BoundExpr) => {
        mapExpr(e, (sub) => {
          if (sub.kind !== 'aggregate') return undefined
          const key = exprKey(sub)
          if (!aggregates.some((a) => exprKey(aggregateExpr(a)) === key)) {
            aggregates.push({
              fn: sub.fn,
              arg: sub.arg,
              distinct: sub.distinct,
              column: this.newColumn(exprToString(sub), sub.type),
              ...(sub.span ? { span: sub.span } : {}),
            })
          }
          return sub
        })
      }
      items.forEach((i) => collect(i.expr))
      if (having) collect(having)
      pendingKeys.forEach((k) => 'expr' in k.key && collect(k.key.expr))

      const rewrite = (e: BoundExpr, clause: string): BoundExpr =>
        mapExpr(e, (sub) => {
          const key = exprKey(sub)
          const group = groupSpecs.find((g) => exprKey(g.expr) === key)
          if (group) return columnRef(group.column)
          if (sub.kind === 'aggregate') {
            const agg = aggregates.find((a) => exprKey(aggregateExpr(a)) === key) as AggregateSpec
            return columnRef(agg.column)
          }
          if (sub.kind === 'column') {
            throw this.error('not_grouped', { column: sub.label, clause }, sub.span)
          }
          return undefined
        })

      node = { kind: 'Aggregate', input: node, groups: groupSpecs, aggregates }
      for (const item of items) item.expr = rewrite(item.expr, 'SELECT')
      if (having) {
        having = rewrite(having, 'HAVING')
        node = { kind: 'Filter', input: node, predicate: having }
      }
      for (const k of pendingKeys) if ('expr' in k.key) k.key.expr = rewrite(k.key.expr, 'ORDER BY')
    }

    const outputs: NamedExpr[] = items.map((item) => ({ expr: item.expr, column: this.newColumn(item.name, item.expr.type) }))
    const projected = [...outputs]
    const sortKeys: SortKey[] = pendingKeys.map(({ key, desc, nullsFirst }) => {
      let column: Column
      if ('output' in key) {
        column = (outputs[key.output] as NamedExpr).column
      } else {
        const existing = outputs.find((o) => exprKey(o.expr) === exprKey(key.expr))
        if (existing) {
          column = existing.column
        } else {
          if (stmt.distinct) {
            throw this.error('distinct_order_by', {}, undefined)
          }
          column = this.newColumn(exprToString(key.expr), key.expr.type)
          projected.push({ expr: key.expr, column })
        }
      }
      // Default: NULLs sort as the largest value (last ascending, first descending).
      return { expr: columnRef(column), desc, nullsFirst: nullsFirst ?? desc }
    })

    node = { kind: 'Project', input: node, exprs: projected }
    if (stmt.distinct) node = { kind: 'Distinct', input: node }
    if (sortKeys.length > 0) node = { kind: 'Sort', input: node, keys: sortKeys }
    if (stmt.limit !== null || stmt.offset !== null) {
      node = { kind: 'Limit', input: node, limit: stmt.limit, offset: stmt.offset ?? 0 }
    }
    if (projected.length > outputs.length) {
      node = { kind: 'Project', input: node, exprs: outputs.map((o) => ({ expr: columnRef(o.column), column: o.column })) }
    }
    return { root: node, columns: outputs.map((o) => o.column) }
  }

  // ---- FROM / JOIN ------------------------------------------------------------

  private planFrom(stmt: SelectStatement): PlanNode {
    if (!stmt.from) return { kind: 'Values' }
    const aliases = new Set<string>()
    let node = this.scan(stmt.from, aliases)
    for (const join of stmt.joins) {
      const right = this.scan(join.table, aliases)
      const leftCols = schemaOf(node)
      const rightCols = schemaOf(right)
      if (join.type === 'cross' || !join.on) {
        node = { kind: 'Join', joinType: 'cross', left: node, right, leftKeys: [], rightKeys: [], residual: null }
        continue
      }
      const on = this.bind(join.on, { scope: [...leftCols, ...rightCols], clause: 'JOIN ... ON', allowAggregates: false })
      const { leftKeys, rightKeys, rest } = splitEquiJoin(on, leftCols, rightCols)
      node = { kind: 'Join', joinType: join.type, left: node, right, leftKeys, rightKeys, residual: andAll(rest) }
    }
    return node
  }

  private scan(ref: TableRef, aliases: Set<string>): PlanNode {
    const table = this.catalog.getTable(ref.name)
    if (!table) {
      const known = this.catalog.tableNames()
      const suggestion = closestMatch(ref.name, known)
      throw this.error('unknown_table', suggestion ? { name: ref.name, suggestion } : { name: ref.name, available: known.join(', ') }, ref.span)
    }
    const alias = ref.alias ?? table.name
    const key = alias.toLowerCase()
    if (aliases.has(key)) {
      throw this.error('duplicate_table_name', { name: alias }, ref.span)
    }
    aliases.add(key)
    const tableColumns: Column[] = table.columns.map((c) => ({
      id: `${key}.${c.name.toLowerCase()}`,
      name: c.name,
      qualifier: alias,
      type: c.type,
    }))
    return { kind: 'Scan', table, alias, tableColumns, columns: tableColumns, filter: null }
  }

  // ---- SELECT list ------------------------------------------------------------

  private bindSelectItems(items: SelectItem[], scope: Column[]): { expr: BoundExpr; name: string; alias: string | null }[] {
    const ctx: BindContext = { scope, clause: 'SELECT', allowAggregates: true }
    return items.flatMap((item) => {
      if (item.kind === 'star') {
        const cols = item.table === null ? scope : scope.filter((c) => c.qualifier?.toLowerCase() === item.table?.toLowerCase())
        if (item.table !== null && cols.length === 0) {
          throw this.error('unknown_star_qualifier', { name: item.table }, item.span)
        }
        if (cols.length === 0) throw this.error('star_without_from', {}, item.span)
        return cols.map((c) => ({ expr: columnRef(c), name: c.name, alias: null }))
      }
      const expr = this.bind(item.expr, ctx)
      const name =
        item.alias ??
        (item.expr.kind === 'column' ? item.expr.name : this.source.slice(item.expr.span.start, item.expr.span.end).replace(/\s+/g, ' '))
      return [{ expr, name, alias: item.alias }]
    })
  }

  /** Resolves an ORDER BY item that refers to an output column by name or 1-based position. */
  private matchOutput(expr: Expr, items: { name: string; alias: string | null }[]): number | undefined {
    if (expr.kind === 'literal' && typeof expr.value === 'number') {
      if (!Number.isInteger(expr.value) || expr.value < 1 || expr.value > items.length) {
        throw this.error('order_by_position_out_of_range', { position: expr.value, count: items.length }, expr.span)
      }
      return expr.value - 1
    }
    if (expr.kind === 'column' && expr.table === null) {
      const index = items.findIndex((i) => i.alias !== null && i.alias.toLowerCase() === expr.name.toLowerCase())
      if (index !== -1) return index
      // A selected column also wins over an ambiguous name in the input, if only one is called that.
      const named = items.flatMap((i, at) => (i.name.toLowerCase() === expr.name.toLowerCase() ? [at] : []))
      if (named.length === 1) return named[0]
    }
    return undefined
  }

  private bindGroupExpr(expr: Expr, items: { expr: BoundExpr; alias: string | null }[], scope: Column[]): BoundExpr {
    if (expr.kind === 'literal' && typeof expr.value === 'number') {
      const item = items[expr.value - 1]
      if (!item || !Number.isInteger(expr.value)) {
        throw this.error('group_by_position_out_of_range', { position: expr.value, count: items.length }, expr.span)
      }
      if (containsAggregate(item.expr)) throw this.error('group_by_aggregate', {}, expr.span)
      return item.expr
    }
    if (expr.kind === 'column' && expr.table === null) {
      const inScope = scope.some((c) => c.name.toLowerCase() === expr.name.toLowerCase())
      const item = items.find((i) => i.alias?.toLowerCase() === expr.name.toLowerCase())
      if (!inScope && item) {
        if (containsAggregate(item.expr)) throw this.error('group_by_aggregate', {}, expr.span)
        return item.expr
      }
    }
    return this.bind(expr, { scope, clause: 'GROUP BY', allowAggregates: false })
  }

  // ---- Expressions ------------------------------------------------------------

  private bind(expr: Expr, ctx: BindContext, insideAggregate = false): BoundExpr {
    const b = (e: Expr) => this.bind(e, ctx, insideAggregate)
    switch (expr.kind) {
      case 'literal':
        return { kind: 'literal', value: expr.value, type: literalType(expr.value) }
      case 'column': {
        const name = expr.name.toLowerCase()
        const aliased = expr.table === null && !insideAggregate ? ctx.aliases?.get(name) : undefined
        if (aliased && !ctx.scope.some((c) => c.name.toLowerCase() === name)) return aliased
        const column = this.resolveColumn(expr.table, expr.name, expr.span, ctx.scope)
        return { ...columnRef(column), span: expr.span }
      }
      case 'unary': {
        const operand = b(expr.operand)
        return {
          kind: 'unary',
          op: expr.op,
          operand,
          type: expr.op === 'NOT' ? 'boolean' : operand.type,
          span: expr.span,
        }
      }
      case 'binary': {
        const left = b(expr.left)
        const right = b(expr.right)
        return { kind: 'binary', op: expr.op, left, right, type: binaryType(expr.op, left.type, right.type), span: expr.span }
      }
      case 'isNull':
        return { kind: 'isNull', operand: b(expr.operand), negated: expr.negated, type: 'boolean' }
      case 'like':
        return {
          kind: 'like',
          operand: b(expr.operand),
          pattern: b(expr.pattern),
          negated: expr.negated,
          caseInsensitive: expr.caseInsensitive,
          type: 'boolean',
        }
      case 'in':
        return { kind: 'in', operand: b(expr.operand), list: expr.list.map(b), negated: expr.negated, type: 'boolean' }
      case 'between':
        return {
          kind: 'between',
          operand: b(expr.operand),
          low: b(expr.low),
          high: b(expr.high),
          negated: expr.negated,
          type: 'boolean',
        }
      case 'case': {
        const whens = expr.whens.map((w) => ({ when: b(w.when), then: b(w.then) }))
        const elseExpr = expr.else ? b(expr.else) : null
        const type = unifyTypes([...whens.map((w) => w.then.type), elseExpr?.type])
        return { kind: 'case', operand: expr.operand ? b(expr.operand) : null, whens, else: elseExpr, type }
      }
      case 'call':
        return this.bindCall(expr, ctx, insideAggregate)
    }
  }

  private bindCall(expr: Extract<Expr, { kind: 'call' }>, ctx: BindContext, insideAggregate: boolean): BoundExpr {
    const name = expr.name
    if (AGGREGATE_FUNCTIONS.has(name)) {
      if (!ctx.allowAggregates) {
        throw this.error('aggregate_not_allowed', { name, clause: ctx.clause }, expr.span)
      }
      if (insideAggregate) throw this.error('nested_aggregate', {}, expr.span)
      const fn = name as AggregateFn
      if (expr.star) return { kind: 'aggregate', fn, arg: null, distinct: false, type: 'integer', span: expr.span }
      if (expr.args.length !== 1) {
        throw this.error('aggregate_argument_count', { name, count: expr.args.length }, expr.span)
      }
      const arg = this.bind(expr.args[0] as Expr, ctx, true)
      if ((fn === 'SUM' || fn === 'AVG') && !isNumericType(arg.type) && arg.type !== 'null') {
        throw this.error('aggregate_not_numeric', { name, expression: exprToString(arg), type: arg.type }, expr.span)
      }
      return { kind: 'aggregate', fn, arg, distinct: expr.distinct, type: aggregateType(fn, arg.type), span: expr.span }
    }

    const fn = SCALAR_FUNCTIONS[name]
    if (!fn) {
      const known = [...Object.keys(SCALAR_FUNCTIONS), ...AGGREGATE_FUNCTIONS]
      throw this.error('unknown_function', { name, suggestion: closestMatch(name, known) }, expr.span)
    }
    if (expr.distinct) throw this.error('distinct_outside_aggregate', { name }, expr.span)
    if (expr.args.length < fn.minArgs || expr.args.length > fn.maxArgs) {
      const max = fn.maxArgs === Infinity ? undefined : fn.maxArgs
      throw this.error('function_argument_count', { name, min: fn.minArgs, max, count: expr.args.length }, expr.span)
    }
    const args = expr.args.map((a) => this.bind(a, ctx, insideAggregate))
    return { kind: 'call', name, args, type: fn.returnType(args.map((a) => a.type)), span: expr.span }
  }

  private resolveColumn(table: string | null, name: string, span: Span, scope: Column[]): Column {
    const lname = name.toLowerCase()
    if (table !== null) {
      const ltable = table.toLowerCase()
      const ofTable = scope.filter((c) => c.qualifier?.toLowerCase() === ltable)
      if (ofTable.length === 0) {
        const qualifiers = [...new Set(scope.map((c) => c.qualifier).filter((q): q is string => q !== null))]
        throw this.error('unknown_qualifier', { name: table, suggestion: closestMatch(table, qualifiers) }, span)
      }
      const match = ofTable.find((c) => c.name.toLowerCase() === lname)
      if (!match) {
        throw this.error('unknown_table_column', { table, name, suggestion: closestMatch(name, ofTable.map((c) => c.name)) }, span)
      }
      return match
    }
    const matches = scope.filter((c) => c.name.toLowerCase() === lname)
    if (matches.length === 1) return matches[0] as Column
    if (matches.length > 1) {
      const options = matches.map((c) => `${c.qualifier ?? ''}.${c.name}`).join(', ')
      throw this.error('ambiguous_column', { name, options }, span)
    }
    if (scope.length === 0) throw this.error('unknown_column_no_from', { name }, span)
    throw this.error('unknown_column', { name, suggestion: closestMatch(name, new Set(scope.map((c) => c.name))) }, span)
  }

  private newColumn(name: string, type: ColumnType): Column {
    return { id: `$${++this.nextId}`, name, qualifier: null, type }
  }

  private error<C extends ErrorCode>(code: C, params: ErrorParamsByCode[C], span: Span | undefined): SqlError {
    return sqlError('semantic', code, params, span, this.source)
  }
}

function columnRef(column: Column): Extract<BoundExpr, { kind: 'column' }> {
  const label = column.qualifier ? `${column.qualifier}.${column.name}` : column.name
  return { kind: 'column', id: column.id, label, type: column.type }
}

function aggregateExpr(spec: AggregateSpec): BoundExpr {
  return { kind: 'aggregate', fn: spec.fn, arg: spec.arg, distinct: spec.distinct, type: spec.column.type }
}

/** Splits an ON condition into hashable `left = right` key pairs and a residual predicate. */
export function splitEquiJoin(
  on: BoundExpr,
  leftCols: Column[],
  rightCols: Column[],
): { leftKeys: BoundExpr[]; rightKeys: BoundExpr[]; rest: BoundExpr[] } {
  const leftIds = new Set(leftCols.map((c) => c.id))
  const rightIds = new Set(rightCols.map((c) => c.id))
  const within = (e: BoundExpr, ids: Set<string>) => {
    const refs = columnRefs(e)
    return refs.size > 0 && [...refs].every((r) => ids.has(r))
  }
  const leftKeys: BoundExpr[] = []
  const rightKeys: BoundExpr[] = []
  const rest: BoundExpr[] = []
  for (const c of conjuncts(on)) {
    if (c.kind === 'binary' && c.op === '=') {
      if (within(c.left, leftIds) && within(c.right, rightIds)) {
        leftKeys.push(c.left)
        rightKeys.push(c.right)
        continue
      }
      if (within(c.right, leftIds) && within(c.left, rightIds)) {
        leftKeys.push(c.right)
        rightKeys.push(c.left)
        continue
      }
    }
    rest.push(c)
  }
  return { leftKeys, rightKeys, rest }
}

function literalType(value: unknown): ColumnType {
  if (value === null) return 'null'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'float'
  if (typeof value === 'boolean') return 'boolean'
  return 'text'
}

function binaryType(op: string, left: ColumnType, right: ColumnType): ColumnType {
  switch (op) {
    case 'AND':
    case 'OR':
    case '=':
    case '<>':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return 'boolean'
    case '||':
      return 'text'
    case '/':
      return 'float'
    default: {
      const types = [left, right].filter((t) => t !== 'null')
      return types.length > 0 && types.every((t) => t === 'integer') ? 'integer' : 'float'
    }
  }
}

function aggregateType(fn: AggregateFn, argType: ColumnType): ColumnType {
  switch (fn) {
    case 'COUNT':
      return 'integer'
    case 'AVG':
      return 'float'
    case 'SUM':
      return argType === 'integer' ? 'integer' : 'float'
    default:
      return argType
  }
}
