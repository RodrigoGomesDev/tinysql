import { sqlError } from './errors'
import { compileExpr, truthy, type EvalContext, type Evaluator } from './evaluate'
import { indexLookup, schemaOf, type AggregateSpec, type PlanNode, type SubqueryExpr } from './plan'
import type { Row, Value } from './types'
import { compareForSort, compareValues, displayValue, hashKey, toNumber } from './values'

/** What happened during a run, keyed by plan node (EXPLAIN ANALYZE style). */
export interface ExecutionStats {
  /** Rows each operator produced, added up over all its runs. */
  rows: Map<PlanNode, number>
  /** Times each subquery was executed. */
  runs: Map<PlanNode, number>
}

interface Context {
  stats: ExecutionStats
  source: string | undefined
  /** Subquery results by plan and argument values, so equal arguments run once. */
  cache: Map<PlanNode, Map<string, Value>>
  sets: Map<PlanNode, Map<string, ValueSet>>
  /** Hash indexes built for correlated scans. */
  indexes: Map<PlanNode, Map<string, Row[]>>
}

/**
 * Volcano-style executor: every operator is a generator that pulls rows from its
 * children on demand, so LIMIT stops upstream work as soon as it has enough rows.
 */
export function execute(plan: PlanNode, source?: string): { rows: Row[]; stats: ExecutionStats } {
  const stats: ExecutionStats = { rows: new Map(), runs: new Map() }
  const context: Context = { stats, source, cache: new Map(), sets: new Map(), indexes: new Map() }
  const rows = [...run(plan, context, [])]
  return { rows, stats }
}

function* run(node: PlanNode, context: Context, params: Row): Generator<Row> {
  const counts = context.stats.rows
  if (!counts.has(node)) counts.set(node, 0)
  for (const row of operator(node, context, params)) {
    counts.set(node, (counts.get(node) ?? 0) + 1)
    yield row
  }
}

function* operator(node: PlanNode, context: Context, params: Row): Generator<Row> {
  const child = (n: PlanNode) => run(n, context, params)
  const evaluation: EvalContext = {
    source: context.source,
    params,
    subquery: (expr, args, operand) => subquery(context, expr, args, operand),
  }
  switch (node.kind) {
    case 'Values':
      yield []
      return

    case 'Derived': {
      const schema = schemaOf(node.input)
      const indexes = node.from.map((id) => schema.findIndex((c) => c.id === id))
      for (const row of child(node.input)) yield indexes.map((i) => row[i] ?? null)
      return
    }

    case 'Scan': {
      const filter = node.filter ? compileExpr(node.filter, node.tableColumns, evaluation) : null
      const indexes = node.columns.map((c) => node.tableColumns.indexOf(c))
      const identity = indexes.length === node.tableColumns.length && indexes.every((v, i) => v === i)
      for (const row of candidates(node, context, params)) {
        if (filter && !truthy(filter(row))) continue
        yield identity ? row : indexes.map((i) => row[i] ?? null)
      }
      return
    }

    case 'Filter': {
      const predicate = compileExpr(node.predicate, schemaOf(node.input), evaluation)
      for (const row of child(node.input)) if (truthy(predicate(row))) yield row
      return
    }

    case 'Project': {
      const exprs = node.exprs.map((e) => compileExpr(e.expr, schemaOf(node.input), evaluation))
      for (const row of child(node.input)) yield exprs.map((e) => e(row))
      return
    }

    case 'Join':
      yield* join(node, child, evaluation)
      return

    case 'Aggregate':
      yield* aggregate(node, child(node.input), evaluation)
      return

    case 'Sort': {
      const schema = schemaOf(node.input)
      const keys = node.keys.map((k) => ({ ...k, eval: compileExpr(k.expr, schema, evaluation) }))
      const decorated = [...child(node.input)].map((row) => ({ row, values: keys.map((k) => k.eval(row)) }))
      decorated.sort((a, b) => {
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i] as (typeof keys)[number]
          let c = compareForSort(a.values[i] ?? null, b.values[i] ?? null, key.desc ? !key.nullsFirst : key.nullsFirst)
          if (key.desc) c = -c
          if (c !== 0) return c
        }
        return 0
      })
      for (const d of decorated) yield d.row
      return
    }

    case 'Distinct': {
      const seen = new Set<string>()
      for (const row of child(node.input)) {
        const key = hashKey(row)
        if (seen.has(key)) continue
        seen.add(key)
        yield row
      }
      return
    }

    case 'Limit': {
      if (node.limit === 0) return
      let skipped = 0
      let emitted = 0
      for (const row of child(node.input)) {
        if (skipped < node.offset) {
          skipped++
          continue
        }
        yield row
        emitted++
        if (node.limit !== null && emitted >= node.limit) return
      }
      return
    }
  }
}

/** The rows a scan has to look at: all of them, or one bucket of an index. */
function candidates(node: Extract<PlanNode, { kind: 'Scan' }>, context: Context, params: Row): Row[] {
  const lookup = indexLookup(node)
  if (!lookup) return node.table.rows
  let index = context.indexes.get(node)
  if (!index) {
    index = new Map()
    for (const row of node.table.rows) {
      const value = row[lookup.column] ?? null
      if (value === null) continue
      const key = hashKey([normalizeKey(value)])
      const bucket = index.get(key)
      if (bucket) bucket.push(row)
      else index.set(key, [row])
    }
    context.indexes.set(node, index)
  }
  const value = compileExpr(lookup.key, [], { source: context.source, params, subquery: () => null })([])
  // The scan filter still runs on the bucket, so this only has to be a superset.
  return value === null ? [] : (index.get(hashKey([normalizeKey(value)])) ?? [])
}

function* join(
  node: Extract<PlanNode, { kind: 'Join' }>,
  child: (n: PlanNode) => Generator<Row>,
  evaluation: EvalContext,
): Generator<Row> {
  const leftSchema = schemaOf(node.left)
  const rightSchema = schemaOf(node.right)
  const combined = [...leftSchema, ...rightSchema]
  const residual = node.residual ? compileExpr(node.residual, combined, evaluation) : null
  const nullRight: Row = rightSchema.map(() => null)
  let matches = (l: Row, r: Row) => !residual || truthy(residual([...l, ...r]))

  if (node.leftKeys.length === 0) {
    const rightRows = [...child(node.right)]
    for (const l of child(node.left)) {
      let matched = false
      for (const r of rightRows) {
        if (!matches(l, r)) continue
        matched = true
        yield [...l, ...r]
      }
      if (!matched && node.joinType === 'left') yield [...l, ...nullRight]
    }
    return
  }

  // Hash join: build on the right input, probe with the left one.
  const leftKeys = node.leftKeys.map((k) => compileExpr(k, leftSchema, evaluation))
  const rightKeys = node.rightKeys.map((k) => compileExpr(k, rightSchema, evaluation))
  // Buckets are coarse (numeric text hashes like a number), so each candidate is
  // confirmed with the comparison `=` uses: '07' matches 7 but not '7'.
  const rest = matches
  matches = (l, r) =>
    leftKeys.every((k, i) => compareValues(k(l) as Exclude<Value, null>, (rightKeys[i] as Evaluator)(r) as Exclude<Value, null>) === 0) &&
    rest(l, r)
  const table = new Map<string, Row[]>()
  for (const r of child(node.right)) {
    const values = rightKeys.map((k) => normalizeKey(k(r)))
    if (values.includes(null)) continue
    const key = hashKey(values)
    const bucket = table.get(key)
    if (bucket) bucket.push(r)
    else table.set(key, [r])
  }
  for (const l of child(node.left)) {
    const values = leftKeys.map((k) => normalizeKey(k(l)))
    const bucket = values.includes(null) ? undefined : table.get(hashKey(values))
    let matched = false
    for (const r of bucket ?? []) {
      if (!matches(l, r)) continue
      matched = true
      yield [...l, ...r]
    }
    if (!matched && node.joinType === 'left') yield [...l, ...nullRight]
  }
}

/** Numeric strings hash like numbers, so values that can compare equal share a bucket. */
function normalizeKey(value: Value): Value {
  if (typeof value === 'string') {
    if (value === 'true' || value === 'false') return value === 'true' ? 1 : 0
    const n = toNumber(value)
    return n !== undefined ? n : value
  }
  if (typeof value === 'boolean') return value ? 1 : 0
  return value
}

interface ValueSet {
  buckets: Map<string, Exclude<Value, null>[]>
  empty: boolean
  hasNull: boolean
}

function subquery(context: Context, expr: SubqueryExpr, args: Row, operand: Value): Value {
  const key = hashKey(args)
  const start = () => {
    context.stats.runs.set(expr.plan, (context.stats.runs.get(expr.plan) ?? 0) + 1)
    return run(expr.plan, context, args)
  }
  const memo = <T>(cache: Map<PlanNode, Map<string, T>>, compute: () => T): T => {
    let byArgs = cache.get(expr.plan)
    if (!byArgs) cache.set(expr.plan, (byArgs = new Map<string, T>()))
    let result = byArgs.get(key)
    if (result === undefined) byArgs.set(key, (result = compute()))
    return result
  }

  switch (expr.mode) {
    case 'exists':
      // Pulling one row is enough: the operators below stop there.
      return memo<Value>(context.cache, () => !start().next().done)
    case 'scalar':
      return memo<Value>(context.cache, () => {
        const rows = start()
        const first = rows.next()
        if (first.done) return null
        if (!rows.next().done) throw sqlError('runtime', 'scalar_subquery_rows', {}, expr.span, context.source)
        return first.value[0] ?? null
      })
    case 'in': {
      const set = memo<ValueSet>(context.sets, () => {
        const built: ValueSet = { buckets: new Map(), empty: true, hasNull: false }
        for (const [value = null] of start()) {
          built.empty = false
          if (value === null) {
            built.hasNull = true
            continue
          }
          const bucket = hashKey([normalizeKey(value)])
          const values = built.buckets.get(bucket)
          if (values) values.push(value)
          else built.buckets.set(bucket, [value])
        }
        return built
      })
      // Nothing is IN an empty result, not even NULL.
      if (set.empty) return expr.negated
      if (operand === null) return null
      const bucket = set.buckets.get(hashKey([normalizeKey(operand)])) ?? []
      if (bucket.some((v) => compareValues(operand, v) === 0)) return !expr.negated
      return set.hasNull ? null : expr.negated
    }
  }
}

interface Accumulator {
  add(value: Value): void
  result(): Value
}

/** Neumaier summation: carries the low-order bits a plain running sum would drop. */
function compensatedSum(): { add(x: number): void; value(): number } {
  let sum = 0
  let lost = 0
  return {
    add: (x) => {
      const next = sum + x
      lost += Math.abs(sum) >= Math.abs(x) ? sum - next + x : x - next + sum
      sum = next
    },
    value: () => (Number.isFinite(sum) ? sum + lost : sum),
  }
}

function createAccumulator(spec: AggregateSpec, source?: string): Accumulator {
  const fail = (value: Value): never => {
    throw sqlError('runtime', 'aggregate_value_not_numeric', { name: spec.fn, value: displayValue(value) }, spec.span, source)
  }
  const numeric = (value: Value): number => toNumber(value) ?? fail(value)
  switch (spec.fn) {
    case 'COUNT': {
      let count = 0
      return {
        add: (v) => {
          if (spec.arg === null || v !== null) count++
        },
        result: () => count,
      }
    }
    case 'SUM':
    case 'AVG': {
      const average = spec.fn === 'AVG'
      const total = compensatedSum()
      let n = 0
      return {
        add: (v) => {
          if (v === null) return
          total.add(numeric(v))
          n++
        },
        result: () => (n === 0 ? null : average ? total.value() / n : total.value()),
      }
    }
    case 'MIN':
    case 'MAX': {
      const sign = spec.fn === 'MIN' ? -1 : 1
      let best: Value = null
      return {
        add: (v) => {
          if (v !== null && (best === null || sign * compareValues(v, best) > 0)) best = v
        },
        result: () => best,
      }
    }
  }
}

/** Wraps an accumulator so it only sees each distinct input value once. */
function distinctAccumulator(inner: Accumulator): Accumulator {
  const seen = new Set<string>()
  return {
    add: (v) => {
      if (v === null) return
      const key = hashKey([v])
      if (seen.has(key)) return
      seen.add(key)
      inner.add(v)
    },
    result: () => inner.result(),
  }
}

function* aggregate(
  node: Extract<PlanNode, { kind: 'Aggregate' }>,
  input: Generator<Row>,
  evaluation: EvalContext,
): Generator<Row> {
  const schema = schemaOf(node.input)
  const groupEvals = node.groups.map((g) => compileExpr(g.expr, schema, evaluation))
  const argEvals: (Evaluator | null)[] = node.aggregates.map((a) => (a.arg ? compileExpr(a.arg, schema, evaluation) : null))
  const newAccumulators = () =>
    node.aggregates.map((spec) => {
      const acc = createAccumulator(spec, evaluation.source)
      return spec.distinct ? distinctAccumulator(acc) : acc
    })

  const groups = new Map<string, { key: Row; accumulators: Accumulator[] }>()
  for (const row of input) {
    const key = groupEvals.map((g) => g(row))
    const hash = hashKey(key)
    let group = groups.get(hash)
    if (!group) {
      group = { key, accumulators: newAccumulators() }
      groups.set(hash, group)
    }
    group.accumulators.forEach((acc, i) => {
      const arg = argEvals[i]
      acc.add(arg ? arg(row) : true)
    })
  }

  // An aggregate without GROUP BY always yields exactly one row, even for empty input.
  if (groups.size === 0 && node.groups.length === 0) {
    groups.set('', { key: [], accumulators: newAccumulators() })
  }
  for (const group of groups.values()) {
    yield [...group.key, ...group.accumulators.map((a) => a.result())]
  }
}
