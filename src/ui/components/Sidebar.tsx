import { useRef, useState } from 'react'
import type { Table } from '../../core'
import type { ExampleQuery } from '../samples'

interface SidebarProps {
  tables: Table[]
  sampleNames: Set<string>
  examples: ExampleQuery[]
  activeExample: string | null
  loadError: string | null
  onFiles: (files: FileList | File[]) => void
  onPreviewTable: (name: string) => void
  onRemoveTable: (name: string) => void
  onExample: (example: ExampleQuery) => void
}

export function Sidebar(props: SidebarProps) {
  const { tables, sampleNames, examples, activeExample, loadError, onFiles, onPreviewTable, onRemoveTable, onExample } = props
  const inputRef = useRef<HTMLInputElement>(null)

  return (
    <aside className="flex flex-col gap-6">
      <section className="rounded-xl border border-border bg-surface">
        <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
          <h2 className="text-sm font-semibold">Tables</h2>
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium text-text transition hover:border-accent/60 hover:text-accent"
          >
            Load CSV
          </button>
          <input
            ref={inputRef}
            type="file"
            accept=".csv,.tsv,text/csv"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) onFiles(e.target.files)
              e.target.value = ''
            }}
          />
        </header>
        <ul className="divide-y divide-border">
          {tables.map((t) => (
            <TableItem
              key={t.name}
              table={t}
              removable={!sampleNames.has(t.name)}
              onPreview={() => onPreviewTable(t.name)}
              onRemove={() => onRemoveTable(t.name)}
            />
          ))}
        </ul>
        <p className="border-t border-border px-5 py-3 text-xs leading-5 text-muted">
          Drop a CSV anywhere on the page. It becomes a table named after the file and never leaves your browser.
        </p>
        {loadError && (
          <p role="alert" className="border-t border-border px-5 py-3 font-mono text-xs leading-5 text-danger">
            {loadError}
          </p>
        )}
      </section>

      <section className="rounded-xl border border-border bg-surface">
        <header className="border-b border-border px-5 py-4">
          <h2 className="text-sm font-semibold">Example queries</h2>
        </header>
        <ul className="p-2">
          {examples.map((ex) => (
            <li key={ex.title}>
              <button
                type="button"
                onClick={() => onExample(ex)}
                className={`w-full rounded-lg px-3 py-2.5 text-left transition hover:bg-surface-2 ${activeExample === ex.title ? 'bg-surface-2' : ''}`}
              >
                <span className={`block text-sm font-medium ${activeExample === ex.title ? 'text-accent' : 'text-text'}`}>{ex.title}</span>
                <span className="mt-0.5 block text-xs text-muted">{ex.description}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    </aside>
  )
}

function TableItem({ table, removable, onPreview, onRemove }: { table: Table; removable: boolean; onPreview: () => void; onRemove: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <li className="px-5 py-3">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <svg viewBox="0 0 16 16" className={`size-3 shrink-0 text-muted transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden="true">
            <path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span className="truncate font-mono text-sm text-text">{table.name}</span>
          <span className="shrink-0 text-xs text-muted tabular-nums">{table.rows.length.toLocaleString('en-US')} rows</span>
        </button>
        <button type="button" onClick={onPreview} className="shrink-0 text-xs text-muted transition hover:text-accent">
          Preview
        </button>
        {removable && (
          <button type="button" onClick={onRemove} className="shrink-0 text-xs text-muted transition hover:text-danger" aria-label={`Remove ${table.name}`}>
            Remove
          </button>
        )}
      </div>
      {open && (
        <ul className="mt-2 space-y-1 pl-5">
          {table.columns.map((c) => (
            <li key={c.name} className="flex items-center justify-between gap-3 font-mono text-xs">
              <span className="truncate text-text/90">{c.name}</span>
              <span className="text-muted">{c.type}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}
