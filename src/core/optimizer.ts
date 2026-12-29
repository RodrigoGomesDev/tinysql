import { compileExpr } from './evaluate'
import { splitEquiJoin } from './planner'
import {
  andAll,
  columnRefs,
  conjuncts,
  exprToString,
  mapExpr,
  mapPlanExprs,
  schemaOf,
  subExpressions,
  withChildren,
  type BoundExpr,
  type PlanNode,
} from './plan'

export interface OptimizerResult {
  plan: PlanNode
  /** Human-readable notes describing each rewrite that fired, shown next to EXPLAIN. */
  applied: string[]
}

export interface OptimizerOptions {
  constantFolding?: boolean
  predicatePushdown?: boolean
  projectionPruning?: boolean
}

/** Rule-based optimizer: constant folding, predicate pushdown, then projection pruning. */
export function optimize(plan: PlanNode, options: OptimizerOptions = {}): OptimizerResult {
  const applied: string[] = []
  const root = optimizePlan(plan, options, applied, new Map())
  return { plan: root, applied }
}

function optimizePlan(plan: PlanNode, options: OptimizerOptions, applied: string[], done: Map<PlanNode, PlanNode>): PlanNode {
  // Subqueries first: each is a plan of its own, and may be referenced by several expressions.
  const inner = (e: BoundExpr): BoundExpr =>
    mapExpr(e, (sub) => {
      if (sub.kind !== 'subquery') return undefined
      let optimized = done.get(sub.plan)
      if (!optimized) {
        optimized = optimizePlan(sub.plan, options, applied, done)
        done.set(sub.plan, optimized)
      }
      return { ...sub, plan: optimized, operand: sub.operand ? inner(sub.operand) : null, args: sub.args.map(inner) }
    })
  let root = mapPlanExprs(plan, inner)
  if (options.constantFolding !== false) root = foldPlan(root, applied)
  if (options.predicatePushdown !== false) root = pushDown(root, [], applied)
  if (options.projectionPruning !== false) root = prune(root, new Set(schemaOf(root).map((c) => c.id)), applied)
  return root
}

// ---- Constant folding ----------------------------------------------------------

/** Evaluates sub-expressions that reference no columns and simplifies boolean identities. */
export function foldConstants(expr: BoundExpr): BoundExpr {
  if (expr.kind === 'literal' || expr.kind === 'column' || expr.kind === 'aggregate' || expr.kind === 'param') return expr
  const rebuilt = withChildren(expr, subExpressions(expr).map(foldConstants))
  if (rebuilt.kind === 'binary' && (rebuilt.op === 'AND' || rebuilt.op === 'OR')) {
    const simplified = simplifyLogic(rebuilt.op, rebuilt.left, rebuilt.right)
    if (simplified) return simplified
  }
  // A subquery has to run to have a value, even when nothing it reads varies.
  if (rebuilt.kind !== 'subquery' && subExpressions(rebuilt).every((c) => c.kind === 'literal')) {
    try {
      const value = compileExpr(rebuilt, [])([])
      return { kind: 'literal', value, type: rebuilt.type }
    } catch {
      // Leave it for the executor so the error surfaces at runtime with its position.
      return rebuilt
    }
  }
  return rebuilt
}

function simplifyLogic(op: 'AND' | 'OR', left: BoundExpr, right: BoundExpr): BoundExpr | undefined {
  const isBool = (e: BoundExpr, v: boolean) => e.kind === 'literal' && e.value === v
  if (op === 'AND') {
    if (isBool(left, false) || isBool(right, false)) return { kind: 'literal', value: false, type: 'boolean' }
    if (isBool(left, true) && isPredicate(right)) return right
    if (isBool(right, true) && isPredicate(left)) return left
  } else {
    if (isBool(left, true) || isBool(right, true)) return { kind: 'literal', value: true, type: 'boolean' }
    if (isBool(left, false) && isPredicate(right)) return right
    if (isBool(right, false) && isPredicate(left)) return left
  }
  return undefined
}

/** True when the expression can only produce TRUE, FALSE or NULL. */
function isPredicate(e: BoundExpr): boolean {
  switch (e.kind) {
    case 'binary':
      return ['AND', 'OR', '=', '<>', '<', '<=', '>', '>='].includes(e.op)
    case 'unary':
      return e.op === 'NOT'
    case 'isNull':
    case 'like':
    case 'in':
    case 'between':
      return true
    case 'literal':
      return e.value === null || typeof e.value === 'boolean'
    default:
      return false
  }
}

function foldPlan(node: PlanNode, applied: string[]): PlanNode {
  let folded = 0
  const fold = (e: BoundExpr): BoundExpr => {
    const result = foldConstants(e)
    if (exprToString(result) !== exprToString(e)) folded++
    return result
  }
  const visit = (n: PlanNode): PlanNode => {
    switch (n.kind) {
      case 'Scan':
        return n.filter ? { ...n, filter: fold(n.filter) } : n
      case 'Values':
        return n
      case 'Filter': {
        const predicate = fold(n.predicate)
        const input = visit(n.input)
        if (predicate.kind === 'literal' && predicate.value === true) {
          applied.push('Removed an always-true filter')
          return input
        }
        return { ...n, input, predicate }
      }
      case 'Project':
        return { ...n, input: visit(n.input), exprs: n.exprs.map((e) => ({ ...e, expr: fold(e.expr) })) }
      case 'Join':
        return {
          ...n,
          left: visit(n.left),
          right: visit(n.right),
          leftKeys: n.leftKeys.map(fold),
          rightKeys: n.rightKeys.map(fold),
          residual: n.residual ? fold(n.residual) : null,
        }
      case 'Aggregate':
        return {
          ...n,
          input: visit(n.input),
          groups: n.groups.map((g) => ({ ...g, expr: fold(g.expr) })),
          aggregates: n.aggregates.map((a) => ({ ...a, arg: a.arg ? fold(a.arg) : null })),
        }
      case 'Sort':
        return { ...n, input: visit(n.input), keys: n.keys.map((k) => ({ ...k, expr: fold(k.expr) })) }
      case 'Derived':
      case 'Distinct':
      case 'Limit':
        return { ...n, input: visit(n.input) }
    }
  }
  const result = visit(node)
  if (folded > 0) applied.unshift(`Folded constants in ${folded} expression${folded === 1 ? '' : 's'}`)
  return result
}

// ---- Predicate pushdown --------------------------------------------------------

function idsOf(node: PlanNode): Set<string> {
  return new Set(schemaOf(node).map((c) => c.id))
}

function refsWithin(expr: BoundExpr, ids: Set<string>): boolean {
  return [...columnRefs(expr)].every((id) => ids.has(id))
}

function withFilter(node: PlanNode, predicates: BoundExpr[]): PlanNode {
  const predicate = andAll(predicates)
  return predicate ? { kind: 'Filter', input: node, predicate } : node
}

/** Moves filter conjuncts as close to the scans as their column references allow. */
function pushDown(node: PlanNode, predicates: BoundExpr[], applied: string[]): PlanNode {
  switch (node.kind) {
    case 'Filter':
      return pushDown(node.input, [...predicates, ...conjuncts(node.predicate)], applied)

    case 'Scan': {
      if (predicates.length === 0) return node
      applied.push(
        `Pushed ${predicates.length === 1 ? 'a predicate' : `${predicates.length} predicates`} into the scan of ${node.alias}`,
      )
      // Plain comparisons first, so a subquery only runs for rows that survive them.
      const all = [...conjuncts(node.filter), ...predicates]
      return { ...node, filter: andAll([...all.filter((p) => !hasSubquery(p)), ...all.filter(hasSubquery)]) }
    }

    case 'Derived': {
      const through = predicates.length > 0 ? throughDerived(node, predicates) : null
      if (through) {
        applied.push(
          `Pushed ${predicates.length === 1 ? 'a predicate' : `${predicates.length} predicates`} into ${node.cte ? `CTE ${node.cte}` : `subquery ${node.alias}`}`,
        )
        return { ...node, input: pushDown(through, [], applied) }
      }
      return withFilter({ ...node, input: pushDown(node.input, [], applied) }, predicates)
    }

    case 'Join': {
      const leftIds = idsOf(node.left)
      const rightIds = idsOf(node.right)
      const toLeft: BoundExpr[] = []
      const toRight: BoundExpr[] = []
      const above: BoundExpr[] = []
      let { joinType, leftKeys, rightKeys, residual } = node

      if (joinType === 'left') {
        // Right-only ON conditions only restrict which right rows can match: safe to push down.
        const residualRest: BoundExpr[] = []
        for (const c of conjuncts(residual)) {
          if (columnRefs(c).size > 0 && refsWithin(c, rightIds)) toRight.push(c)
          else residualRest.push(c)
        }
        residual = andAll(residualRest)
        // A WHERE predicate on the left side commutes with a LEFT JOIN; right-side ones do not.
        for (const p of predicates) (refsWithin(p, leftIds) ? toLeft : above).push(p)
      } else {
        const candidates = [...conjuncts(residual), ...predicates]
        const remaining: BoundExpr[] = []
        for (const p of candidates) {
          if (refsWithin(p, leftIds)) toLeft.push(p)
          else if (refsWithin(p, rightIds)) toRight.push(p)
          else remaining.push(p)
        }
        const split = splitEquiJoin(andAll(remaining) ?? { kind: 'literal', value: true, type: 'boolean' }, schemaOf(node.left), schemaOf(node.right))
        if (split.leftKeys.length > 0) {
          if (joinType === 'cross') applied.push('Turned a cross join with an equality predicate into a hash join')
          leftKeys = [...leftKeys, ...split.leftKeys]
          rightKeys = [...rightKeys, ...split.rightKeys]
        }
        const rest = split.rest.filter((e) => !(e.kind === 'literal' && e.value === true))
        if (joinType === 'cross' && (leftKeys.length > 0 || rest.length > 0)) joinType = 'inner'
        residual = andAll(rest)
      }

      const joined: PlanNode = {
        ...node,
        joinType,
        leftKeys,
        rightKeys,
        residual,
        left: pushDown(node.left, toLeft, applied),
        right: pushDown(node.right, toRight, applied),
      }
      return withFilter(joined, above)
    }

    case 'Values':
      return withFilter(node, predicates)

    default: {
      // Filters above Project/Aggregate/Sort/Distinct/Limit reference their outputs; keep them here.
      const input = pushDown(node.input, [], applied)
      return withFilter({ ...node, input }, predicates)
    }
  }
}

function hasSubquery(expr: BoundExpr): boolean {
  return expr.kind === 'subquery' || subExpressions(expr).some(hasSubquery)
}

/**
 * Rewrites predicates over a subquery's output in terms of its input and places them below
 * its projection. Returns null when that would change the result (there is a LIMIT in the way).
 */
function throughDerived(node: Extract<PlanNode, { kind: 'Derived' }>, predicates: BoundExpr[]): PlanNode | null {
  const insert = (input: PlanNode): PlanNode | null => {
    if (input.kind === 'Sort' || input.kind === 'Distinct') {
      const next = insert(input.input)
      return next ? { ...input, input: next } : null
    }
    if (input.kind !== 'Project') return null
    const source = new Map(input.exprs.map((e) => [e.column.id, e.expr]))
    const outer = new Map(node.columns.map((c, i) => [c.id, source.get(node.from[i] as string)]))
    // The extra projection that drops hidden sort columns only renames: go through it.
    if (input.input.kind === 'Sort' || input.input.kind === 'Limit') return null
    const rewritten = predicates.map((p) => mapExpr(p, (e) => (e.kind === 'column' ? outer.get(e.id) : undefined)))
    return { ...input, input: withFilter(input.input, rewritten) }
  }
  return insert(node.input)
}

// ---- Projection pruning --------------------------------------------------------

function addRefs(into: Set<string>, exprs: (BoundExpr | null)[]): Set<string> {
  for (const e of exprs) if (e) columnRefs(e, into)
  return into
}

/** Drops columns no ancestor needs, so scans only materialize what the query reads. */
function prune(node: PlanNode, required: Set<string>, applied: string[]): PlanNode {
  switch (node.kind) {
    case 'Scan': {
      const columns = node.tableColumns.filter((c) => required.has(c.id))
      const dropped = node.tableColumns.length - columns.length
      if (dropped > 0) {
        applied.push(`Pruned ${dropped} unused column${dropped === 1 ? '' : 's'} from ${node.alias}`)
      }
      return { ...node, columns }
    }
    case 'Values':
      return node
    case 'Derived': {
      const kept = node.columns.flatMap((c, i) => (required.has(c.id) ? [i] : []))
      const columns = kept.map((i) => node.columns[i] as (typeof node.columns)[number])
      const from = kept.map((i) => node.from[i] as string)
      return { ...node, columns, from, input: prune(node.input, new Set(from), applied) }
    }
    case 'Filter':
      return { ...node, input: prune(node.input, addRefs(new Set(required), [node.predicate]), applied) }
    case 'Project': {
      const exprs = node.exprs.filter((e) => required.has(e.column.id))
      const kept = exprs.length > 0 ? exprs : node.exprs
      return { ...node, exprs: kept, input: prune(node.input, addRefs(new Set(), kept.map((e) => e.expr)), applied) }
    }
    case 'Join': {
      const needed = addRefs(new Set(required), [...node.leftKeys, ...node.rightKeys, node.residual])
      return { ...node, left: prune(node.left, needed, applied), right: prune(node.right, needed, applied) }
    }
    case 'Aggregate': {
      const needed = addRefs(new Set(), [...node.groups.map((g) => g.expr), ...node.aggregates.map((a) => a.arg)])
      return { ...node, input: prune(node.input, needed, applied) }
    }
    case 'Sort':
      return { ...node, input: prune(node.input, addRefs(new Set(required), node.keys.map((k) => k.expr)), applied) }
    case 'Distinct':
      // DISTINCT compares whole rows, so every input column matters.
      return { ...node, input: prune(node.input, idsOf(node.input), applied) }
    case 'Limit':
      return { ...node, input: prune(node.input, required, applied) }
  }
}
