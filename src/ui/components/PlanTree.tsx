import type { ExplainNode } from '../../core'

const OPERATOR_LABEL: Record<ExplainNode['operator'], string> = {
  Scan: 'Scan',
  Values: 'Values',
  Subquery: 'Subquery',
  CTE: 'CTE',
  Filter: 'Filter',
  Project: 'Project',
  Join: 'Join',
  HashJoin: 'Hash Join',
  NestedLoopJoin: 'Nested Loop Join',
  Aggregate: 'Aggregate',
  Sort: 'Sort',
  Distinct: 'Distinct',
  Limit: 'Limit',
}

/** Renders the operator tree top-down: the root produces the final rows, leaves read tables. */
export function PlanTree({ node }: { node: ExplainNode }) {
  return (
    <div className="scrollbar-thin overflow-auto px-4 py-6 sm:px-6">
      <div className="mx-auto w-max min-w-full">
        <Subtree node={node} />
      </div>
    </div>
  )
}

function Subtree({ node }: { node: ExplainNode }) {
  const children = node.children
  return (
    <div className="flex flex-col items-center">
      <PlanCard node={node} />
      {children.length > 0 && <div className="h-5 w-px bg-border" />}
      {children.length === 1 && children[0] && <Subtree node={children[0]} />}
      {children.length > 1 && (
        <div className="flex items-start">
          {children.map((child, i) => (
            <div key={i} className="relative flex flex-col items-center px-3 pt-5">
              <div
                className={`absolute top-0 h-px bg-border ${i === 0 ? 'right-0 left-1/2' : i === children.length - 1 ? 'right-1/2 left-0' : 'inset-x-0'}`}
              />
              <div className="absolute top-0 left-1/2 h-5 w-px bg-border" />
              <Subtree node={child} />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function PlanCard({ node }: { node: ExplainNode }) {
  const leaf = node.children.length === 0
  return (
    <div className={`w-64 max-w-[80vw] rounded-xl border bg-surface-2 px-4 py-3 shadow-sm sm:w-72 ${leaf ? 'border-accent/40' : 'border-border'}`}>
      {node.label && <p className="mb-2 border-b border-border pb-2 font-mono text-[11px] leading-4 break-words text-muted">{node.label}</p>}
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs font-semibold tracking-wider text-accent uppercase">{OPERATOR_LABEL[node.operator]}</span>
        {node.rows !== undefined && (
          <span className="rounded-md bg-bg px-1.5 py-0.5 font-mono text-[11px] text-muted tabular-nums">
            {node.rows.toLocaleString('en-US')} {node.rows === 1 ? 'row' : 'rows'}
            {node.runs !== undefined && ` · ${node.runs.toLocaleString('en-US')} ${node.runs === 1 ? 'run' : 'runs'}`}
          </span>
        )}
      </div>
      {node.title && <p className="mt-1.5 font-mono text-[12px] leading-5 break-words text-text">{node.title}</p>}
      {node.details.length > 0 && (
        <dl className="mt-2 space-y-1 border-t border-border pt-2 font-mono text-[11px] leading-4">
          {node.details.map((d) => (
            <div key={d.label} className="flex gap-2">
              <dt className="shrink-0 text-muted">{d.label}</dt>
              <dd className="break-words text-text/90">{d.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}
