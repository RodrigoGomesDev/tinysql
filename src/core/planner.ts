import type { CommonTableExpression, Expr, SelectItem, SelectStatement, TableRef } from './ast'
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
  subExpressions,
  type AggregateFn,
  type AggregateSpec,
  type BoundExpr,
  type Column,
  type NamedExpr,
  type PlanNode,
  type SortKey,
  type SubqueryExpr,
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

/** Names visible from enclosing queries, for correlated references. */
interface Frame {
  outer: { columns: Column[]; frame: Frame } | null
  /** Values this query reads from `outer`, one per `param` index. */
  args: BoundExpr[]
}

/** A WITH entry together with the entries its body can see. */
interface CteBinding {
  cte: CommonTableExpression
  ctes: Ctes
}

type Ctes = ReadonlyMap<string, CteBinding>

interface Env {
  frame: Frame
  ctes: Ctes
}

const rootEnv = (ctes: Ctes = new Map()): Env => ({ frame: { outer: null, args: [] }, ctes })

interface BindContext extends Env {
  scope: Column[]
  /** Clause name used in error messages, e.g. "WHERE". */
  clause: string
  allowAggregates: boolean
  /** Select aliases visible to the clause when no input column has the name. */
  aliases?: Map<string, BoundExpr>
}

/** Translates a parsed SELECT into a tree of logical operators with every name resolved. */
export function planSelect(stmt: SelectStatement, catalog: Catalog, source: string): LogicalPlan {
  return new Planner(catalog, source).query(stmt, rootEnv())
}

class Planner {
  private nextId = 0
  private nextSubquery = 0
  private nextScan = 0
  private readonly catalog: Catalog
  private readonly source: string

  constructor(catalog: Catalog, source: string) {
    this.catalog = catalog
    this.source = source
  }

  query(stmt: SelectStatement, env: Env): LogicalPlan {
    let ctes = env.ctes
    const declared = new Set<string>()
    for (const cte of stmt.with) {
      const key = cte.name.toLowerCase()
      if (declared.has(key)) throw this.error('duplicate_cte', { name: cte.name }, cte.span)
      declared.add(key)
      const binding = { cte, ctes }
      // Planned here so that mistakes surface even when the entry is never referenced.
      this.planCte(binding)
      ctes = new Map(ctes).set(key, binding)
    }
    return this.select(stmt, { frame: env.frame, ctes })
  }

  private planCte({ cte, ctes }: CteBinding): LogicalPlan {
    const plan = this.query(cte.query, rootEnv(ctes))
    if (cte.columns && cte.columns.length !== plan.columns.length) {
      throw this.error('cte_column_count', { name: cte.name, expected: cte.columns.length, count: plan.columns.length }, cte.span)
    }
    return plan
  }

  private select(stmt: SelectStatement, env: Env): LogicalPlan {
    let node = this.planFrom(stmt, env)
    const scope = schemaOf(node)

    if (stmt.where) {
      const predicate = this.bind(stmt.where, { ...env, scope, clause: 'WHERE', allowAggregates: false })
      node = { kind: 'Filter', input: node, predicate }
    }

    const items = this.bindSelectItems(stmt.items, { ...env, scope, clause: 'SELECT', allowAggregates: true })
    const aggCtx: BindContext = { ...env, scope, clause: 'HAVING', allowAggregates: true }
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
      const groups = stmt.groupBy.map((g) => this.bindGroupExpr(g, items, { ...env, scope, clause: 'GROUP BY', allowAggregates: false }))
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

  private planFrom(stmt: SelectStatement, env: Env): PlanNode {
    if (!stmt.from) return { kind: 'Values' }
    const aliases = new Set<string>()
    let node = this.scan(stmt.from, aliases, env)
    for (const join of stmt.joins) {
      const right = this.scan(join.table, aliases, env)
      const leftCols = schemaOf(node)
      const rightCols = schemaOf(right)
      if (join.type === 'cross' || !join.on) {
        node = { kind: 'Join', joinType: 'cross', left: node, right, leftKeys: [], rightKeys: [], residual: null }
        continue
      }
      const on = this.bind(join.on, { ...env, scope: [...leftCols, ...rightCols], clause: 'JOIN ... ON', allowAggregates: false })
      const { leftKeys, rightKeys, rest } = splitEquiJoin(on, leftCols, rightCols)
      node = { kind: 'Join', joinType: join.type, left: node, right, leftKeys, rightKeys, residual: andAll(rest) }
    }
    return node
  }

  private scan(ref: TableRef, aliases: Set<string>, env: Env): PlanNode {
    const claim = (alias: string) => {
      const key = alias.toLowerCase()
      if (aliases.has(key)) throw this.error('duplicate_table_name', { name: alias }, ref.span)
      aliases.add(key)
      return key
    }
    if (ref.query) {
      const alias = ref.alias ?? `subquery_${++this.nextScan}`
      claim(alias)
      // Same frame: the subquery sees enclosing queries, but not its siblings in FROM.
      return this.derived(this.query(ref.query, env), alias, null)
    }
    const binding = env.ctes.get(ref.name.toLowerCase())
    if (binding) {
      const alias = ref.alias ?? binding.cte.name
      claim(alias)
      return this.derived(this.planCte(binding), alias, binding.cte.name, binding.cte.columns)
    }
    const table = this.catalog.getTable(ref.name)
    if (!table) {
      const known = [...[...env.ctes.values()].map((b) => b.cte.name), ...this.catalog.tableNames()]
      const suggestion = closestMatch(ref.name, known)
      throw this.error('unknown_table', suggestion ? { name: ref.name, suggestion } : { name: ref.name, available: known.join(', ') }, ref.span)
    }
    const alias = ref.alias ?? table.name
    const key = claim(alias)
    // Unique per scan: the same table can be read by a query and by its subqueries.
    const scan = ++this.nextScan
    const tableColumns: Column[] = table.columns.map((c) => ({
      id: `${key}.${c.name.toLowerCase()}@${scan}`,
      name: c.name,
      qualifier: alias,
      type: c.type,
    }))
    return { kind: 'Scan', table, alias, tableColumns, columns: tableColumns, filter: null }
  }

  private derived(plan: LogicalPlan, alias: string, cte: string | null, names?: string[] | null): PlanNode {
    const scan = ++this.nextScan
    const columns = plan.columns.map((c, i) => {
      const name = names?.[i] ?? c.name
      return { id: `${alias.toLowerCase()}.${name.toLowerCase()}@${scan}.${i}`, name, qualifier: alias, type: c.type }
    })
    return { kind: 'Derived', input: plan.root, alias, cte, columns, from: plan.columns.map((c) => c.id) }
  }

  // ---- SELECT list ------------------------------------------------------------

  private bindSelectItems(items: SelectItem[], ctx: BindContext): { expr: BoundExpr; name: string; alias: string | null }[] {
    const { scope } = ctx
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

  private bindGroupExpr(expr: Expr, items: { expr: BoundExpr; alias: string | null }[], ctx: BindContext): BoundExpr {
    const { scope } = ctx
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
    return this.bind(expr, ctx)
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
        return this.resolveColumn(expr.table, expr.name, expr.span, ctx)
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
      case 'subquery':
        return this.bindSubquery('scalar', expr.query, ctx, expr.span)
      case 'exists':
        return this.bindSubquery('exists', expr.query, ctx, expr.span)
      case 'inQuery':
        return this.bindSubquery('in', expr.query, ctx, expr.span, b(expr.operand), expr.negated)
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
      if (columnRefs(arg).size === 0 && containsParam(arg)) throw this.error('outer_aggregate', { name }, expr.span)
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

  private bindSubquery(
    mode: SubqueryExpr['mode'],
    query: SelectStatement,
    ctx: BindContext,
    span: Span,
    operand: BoundExpr | null = null,
    negated = false,
  ): SubqueryExpr {
    const number = ++this.nextSubquery
    const frame: Frame = { outer: { columns: ctx.scope, frame: ctx.frame }, args: [] }
    const plan = this.query(query, { frame, ctes: ctx.ctes })
    if (mode !== 'exists' && plan.columns.length !== 1) {
      throw this.error('subquery_column_count', { count: plan.columns.length }, span)
    }
    const type = mode === 'scalar' ? (plan.columns[0] as Column).type : 'boolean'
    return { kind: 'subquery', mode, number, plan: plan.root, operand, args: frame.args, negated, type, span }
  }

  private resolveColumn(table: string | null, name: string, span: Span, ctx: BindContext): BoundExpr {
    const found = this.lookup(table, name, span, ctx.scope, ctx.frame)
    if (found) return found.kind === 'column' ? { ...found, span } : found

    // Nothing matched here or further out: describe the problem in terms of the nearest names.
    const visible = [...ctx.scope]
    for (let outer = ctx.frame.outer; outer; outer = outer.frame.outer) visible.push(...outer.columns)
    if (table !== null) {
      const qualifiers = [...new Set(visible.map((c) => c.qualifier).filter((q): q is string => q !== null))]
      throw this.error('unknown_qualifier', { name: table, suggestion: closestMatch(table, qualifiers) }, span)
    }
    if (visible.length === 0) throw this.error('unknown_column_no_from', { name }, span)
    throw this.error('unknown_column', { name, suggestion: closestMatch(name, new Set(visible.map((c) => c.name))) }, span)
  }

  /** Finds a name in this query's FROM, then outwards; outer matches become parameters. */
  private lookup(table: string | null, name: string, span: Span, scope: Column[], frame: Frame): BoundExpr | undefined {
    const lname = name.toLowerCase()
    const ltable = table?.toLowerCase()
    const ofTable = table === null ? scope : scope.filter((c) => c.qualifier?.toLowerCase() === ltable)
    const matches = ofTable.filter((c) => c.name.toLowerCase() === lname)
    if (matches.length === 1) return columnRef(matches[0] as Column)
    if (matches.length > 1) {
      const options = matches.map((c) => `${c.qualifier ?? ''}.${c.name}`).join(', ')
      throw this.error('ambiguous_column', { name, options }, span)
    }
    if (table !== null && ofTable.length > 0) {
      throw this.error('unknown_table_column', { table, name, suggestion: closestMatch(name, ofTable.map((c) => c.name)) }, span)
    }
    if (!frame.outer) return undefined
    const outer = this.lookup(table, name, span, frame.outer.columns, frame.outer.frame)
    if (!outer) return undefined
    const key = exprKey(outer)
    let index = frame.args.findIndex((a) => exprKey(a) === key)
    if (index === -1) index = frame.args.push(outer) - 1
    const label = outer.kind === 'column' || outer.kind === 'param' ? outer.label : name
    return { kind: 'param', index, label, type: outer.type }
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

function containsParam(expr: BoundExpr): boolean {
  return expr.kind === 'param' || subExpressions(expr).some(containsParam)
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
