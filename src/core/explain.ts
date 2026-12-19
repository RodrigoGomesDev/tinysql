import type { ExecutionStats } from './executor'
import { childrenOf, exprToString, type PlanNode } from './plan'

/** Presentation-friendly view of a plan operator, independent of any UI framework. */
export interface ExplainNode {
  operator: PlanNode['kind'] | 'HashJoin' | 'NestedLoopJoin'
  /** One-line summary, e.g. "movies AS m". */
  title: string
  details: { label: string; value: string }[]
  /** Rows emitted by this operator when the plan was executed. */
  rows?: number
  children: ExplainNode[]
}

export function describePlan(node: PlanNode, stats?: ExecutionStats): ExplainNode {
  const base = describe(node)
  const rows = stats?.get(node)
  return {
    ...base,
    ...(rows !== undefined ? { rows } : {}),
    children: childrenOf(node).map((c) => describePlan(c, stats)),
  }
}

function describe(node: PlanNode): Omit<ExplainNode, 'children' | 'rows'> {
  switch (node.kind) {
    case 'Scan': {
      const title = node.alias.toLowerCase() === node.table.name.toLowerCase() ? node.table.name : `${node.table.name} AS ${node.alias}`
      const details = [
        {
          label: 'columns',
          value:
            node.columns.length === node.tableColumns.length
              ? `all ${node.columns.length}`
              : node.columns.length === 0
                ? 'none'
                : `${node.columns.map((c) => c.name).join(', ')} (${node.columns.length} of ${node.tableColumns.length})`,
        },
      ]
      if (node.filter) details.push({ label: 'filter', value: exprToString(node.filter) })
      return { operator: 'Scan', title, details }
    }
    case 'Values':
      return { operator: 'Values', title: 'single row', details: [] }
    case 'Filter':
      return { operator: 'Filter', title: exprToString(node.predicate), details: [] }
    case 'Project':
      return {
        operator: 'Project',
        title: node.exprs
          .map((e) => {
            const text = exprToString(e.expr)
            const bare = text.split('.').pop()
            return bare === e.column.name || text === e.column.name ? text : `${text} AS ${e.column.name}`
          })
          .join(', '),
        details: [],
      }
    case 'Join': {
      const hashed = node.leftKeys.length > 0
      const details: { label: string; value: string }[] = []
      if (hashed) {
        details.push({
          label: 'keys',
          value: node.leftKeys.map((k, i) => `${exprToString(k)} = ${exprToString(node.rightKeys[i] ?? k)}`).join(' AND '),
        })
      }
      if (node.residual) details.push({ label: 'condition', value: exprToString(node.residual) })
      return {
        operator: hashed ? 'HashJoin' : 'NestedLoopJoin',
        title: node.joinType === 'left' ? 'LEFT' : node.joinType === 'cross' ? 'CROSS' : 'INNER',
        details,
      }
    }
    case 'Aggregate': {
      const details: { label: string; value: string }[] = []
      if (node.groups.length > 0) details.push({ label: 'group by', value: node.groups.map((g) => exprToString(g.expr)).join(', ') })
      if (node.aggregates.length > 0) details.push({ label: 'compute', value: node.aggregates.map((a) => a.column.name).join(', ') })
      return { operator: 'Aggregate', title: node.groups.length > 0 ? 'hash aggregate' : 'single group', details }
    }
    case 'Sort':
      return {
        operator: 'Sort',
        title: node.keys.map((k) => `${exprToString(k.expr)} ${k.desc ? 'DESC' : 'ASC'}`).join(', '),
        details: [],
      }
    case 'Distinct':
      return { operator: 'Distinct', title: 'hash distinct', details: [] }
    case 'Limit': {
      const parts = []
      if (node.limit !== null) parts.push(`limit ${node.limit}`)
      if (node.offset > 0) parts.push(`offset ${node.offset}`)
      return { operator: 'Limit', title: parts.join(', '), details: [] }
    }
  }
}

/** Indented text rendering, used by `EXPLAIN [ANALYZE] SELECT ...` and handy in tests. */
export function formatPlan(node: ExplainNode, indent = ''): string {
  const rows = node.rows !== undefined ? `  (rows=${node.rows})` : ''
  const lines = [`${indent}${node.operator} ${node.title}`.trimEnd() + rows]
  for (const d of node.details) lines.push(`${indent}    ${d.label}: ${d.value}`)
  for (const child of node.children) lines.push(formatPlan(child, `${indent}  `))
  return lines.join('\n')
}
