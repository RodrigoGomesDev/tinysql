import { displayValue, type QueryResult, type Value } from '../../core'

const MAX_RENDERED_ROWS = 500

export function ResultsTable({ result }: { result: QueryResult }) {
  const { columns, rows } = result
  if (rows.length === 0) {
    return <p className="px-5 py-10 text-center text-sm text-muted">The query returned no rows.</p>
  }
  if (result.explain) {
    return (
      <pre className="scrollbar-thin max-h-[28rem] overflow-auto px-4 py-4 font-mono text-[12px] leading-5 text-text sm:px-5">
        {rows.map((row) => row[0]).join('\n')}
      </pre>
    )
  }
  const visible = rows.length > MAX_RENDERED_ROWS ? rows.slice(0, MAX_RENDERED_ROWS) : rows
  const numeric = columns.map((c) => c.type === 'integer' || c.type === 'float')

  return (
    <div className="scrollbar-thin max-h-[28rem] overflow-auto">
      <table className="w-full border-separate border-spacing-0 text-left text-[13px]">
        <thead className="sticky top-0 z-10 bg-surface">
          <tr>
            <th className="w-10 border-b border-border px-3 py-2.5 text-right font-mono text-xs font-normal text-muted/60">#</th>
            {columns.map((c, i) => (
              <th key={i} className={`border-b border-border px-3 py-2.5 font-medium whitespace-nowrap ${numeric[i] ? 'text-right' : ''}`}>
                <span className="text-text">{c.name}</span>
                <span className="ml-2 font-mono text-[11px] font-normal text-muted/70">{c.type}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="font-mono">
          {visible.map((row, r) => (
            <tr key={r} className="hover:bg-surface-2/70">
              <td className="border-b border-border/50 px-3 py-1.5 text-right text-xs text-muted/50 tabular-nums">{r + 1}</td>
              {row.map((value, c) => (
                <td
                  key={c}
                  className={`max-w-[22rem] truncate border-b border-border/50 px-3 py-1.5 whitespace-nowrap ${numeric[c] ? 'text-right tabular-nums' : ''}`}
                  title={value === null ? undefined : displayValue(value)}
                >
                  <Cell value={value} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > MAX_RENDERED_ROWS && (
        <p className="px-5 py-3 text-xs text-muted">
          Showing the first {MAX_RENDERED_ROWS} of {rows.length} rows. Add a LIMIT to narrow the result.
        </p>
      )}
    </div>
  )
}

function Cell({ value }: { value: Value }) {
  if (value === null) return <span className="text-muted/60 italic">NULL</span>
  if (typeof value === 'boolean') return <span className="text-syntax-number">{String(value)}</span>
  return <>{displayValue(value)}</>
}
