import { sqlError } from './errors'
import { compileExpr, truthy, type Evaluator } from './evaluate'
import { schemaOf, type AggregateSpec, type PlanNode } from './plan'
import type { Row, Value } from './types'
import { compareForSort, compareValues, displayValue, hashKey, toNumber } from './values'

/** Rows produced by each operator during a run, keyed by plan node (EXPLAIN ANALYZE style). */
export type ExecutionStats = Map<PlanNode, number>

/**
 * Volcano-style executor: every operator is a generator that pulls rows from its
 * children on demand, so LIMIT stops upstream work as soon as it has enough rows.
 */
export function execute(plan: PlanNode, source?: string): { rows: Row[]; stats: ExecutionStats } {
  const stats: ExecutionStats = new Map()
  const rows = [...run(plan, stats, source)]
  return { rows, stats }
}

function* run(node: PlanNode, stats: ExecutionStats, source?: string): Generator<Row> {
  stats.set(node, 0)
  for (const row of operator(node, stats, source)) {
    stats.set(node, (stats.get(node) ?? 0) + 1)
    yield row
  }
}

function* operator(node: PlanNode, stats: ExecutionStats, source?: string): Generator<Row> {
  const child = (n: PlanNode) => run(n, stats, source)
  switch (node.kind) {
    case 'Values':
      yield []
      return

    case 'Scan': {
      const filter = node.filter ? compileExpr(node.filter, node.tableColumns, source) : null
      const indexes = node.columns.map((c) => node.tableColumns.indexOf(c))
      const identity = indexes.length === node.tableColumns.length && indexes.every((v, i) => v === i)
      for (const row of node.table.rows) {
        if (filter && !truthy(filter(row))) continue
        yield identity ? row : indexes.map((i) => row[i] ?? null)
      }
      return
    }

    case 'Filter': {
      const predicate = compileExpr(node.predicate, schemaOf(node.input), source)
      for (const row of child(node.input)) if (truthy(predicate(row))) yield row
      return
    }

    case 'Project': {
      const exprs = node.exprs.map((e) => compileExpr(e.expr, schemaOf(node.input), source))
      for (const row of child(node.input)) yield exprs.map((e) => e(row))
      return
    }

    case 'Join':
      yield* join(node, child, source)
      return

    case 'Aggregate':
      yield* aggregate(node, child(node.input), source)
      return

    case 'Sort': {
      const schema = schemaOf(node.input)
      const keys = node.keys.map((k) => ({ ...k, eval: compileExpr(k.expr, schema, source) }))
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

function* join(
  node: Extract<PlanNode, { kind: 'Join' }>,
  child: (n: PlanNode) => Generator<Row>,
  source?: string,
): Generator<Row> {
  const leftSchema = schemaOf(node.left)
  const rightSchema = schemaOf(node.right)
  const combined = [...leftSchema, ...rightSchema]
  const residual = node.residual ? compileExpr(node.residual, combined, source) : null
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
  const leftKeys = node.leftKeys.map((k) => compileExpr(k, leftSchema, source))
  const rightKeys = node.rightKeys.map((k) => compileExpr(k, rightSchema, source))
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
  source?: string,
): Generator<Row> {
  const schema = schemaOf(node.input)
  const groupEvals = node.groups.map((g) => compileExpr(g.expr, schema, source))
  const argEvals: (Evaluator | null)[] = node.aggregates.map((a) => (a.arg ? compileExpr(a.arg, schema, source) : null))
  const newAccumulators = () =>
    node.aggregates.map((spec) => {
      const acc = createAccumulator(spec, source)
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
