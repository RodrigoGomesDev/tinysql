import { useCallback, useEffect, useState } from 'react'
import { Database, SqlError, type QueryResult, type Span, type Table } from '../core'
import { PlanTree } from './components/PlanTree'
import { ResultsTable } from './components/ResultsTable'
import { Sidebar } from './components/Sidebar'
import { SqlEditor } from './components/SqlEditor'
import { errorSpanFor, previewQuery } from './query'
import { EXAMPLES, SAMPLE_FILES, type ExampleQuery } from './samples'

type Outcome = { kind: 'result'; result: QueryResult } | { kind: 'error'; message: string; sql: string; span?: Span | undefined } | null
type Tab = 'results' | 'plan'

function createDatabase(): Database {
  const db = new Database()
  for (const { fileName, text } of SAMPLE_FILES) db.loadCsv(fileName, text)
  return db
}

const SAMPLE_NAMES = new Set(['movies', 'ratings', 'countries'])
const FIRST_EXAMPLE = EXAMPLES[0] as ExampleQuery

function runQuery(db: Database, sql: string): Outcome {
  try {
    return { kind: 'result', result: db.query(sql) }
  } catch (error) {
    if (error instanceof SqlError) return { kind: 'error', message: error.format(), sql, span: error.span }
    return { kind: 'error', message: error instanceof Error ? error.message : String(error), sql }
  }
}

export function App() {
  const [db] = useState(createDatabase)
  const [tables, setTables] = useState<Table[]>(() => db.listTables())
  const [sql, setSql] = useState(FIRST_EXAMPLE.sql)
  const [outcome, setOutcome] = useState<Outcome>(() => runQuery(db, FIRST_EXAMPLE.sql))
  const [tab, setTab] = useState<Tab>('results')
  const [showOptimized, setShowOptimized] = useState(true)
  const [activeExample, setActiveExample] = useState<string | null>(FIRST_EXAMPLE.title)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)

  const run = useCallback(
    (text: string) => {
      setOutcome(runQuery(db, text))
    },
    [db],
  )

  const loadFiles = useCallback(
    async (files: FileList | File[]) => {
      setLoadError(null)
      let last: string | null = null
      for (const file of Array.from(files)) {
        try {
          const text = await file.text()
          const table = db.loadCsv(file.name, text, file.name.toLowerCase().endsWith('.tsv') ? { delimiter: '\t' } : {})
          last = table.name
        } catch (error) {
          const message = error instanceof SqlError ? error.message : String(error)
          setLoadError(`${file.name}: ${message}`)
        }
      }
      setTables(db.listTables())
      if (last) {
        const query = previewQuery(last)
        setSql(query)
        setActiveExample(null)
        setTab('results')
        run(query)
      }
    },
    [db, run],
  )

  useEffect(() => {
    let depth = 0
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files') ?? false
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth++
      setDragging(true)
    }
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) setDragging(false)
    }
    const onOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault()
    }
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth = 0
      setDragging(false)
      if (e.dataTransfer?.files.length) void loadFiles(e.dataTransfer.files)
    }
    window.addEventListener('dragenter', onEnter)
    window.addEventListener('dragleave', onLeave)
    window.addEventListener('dragover', onOver)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onEnter)
      window.removeEventListener('dragleave', onLeave)
      window.removeEventListener('dragover', onOver)
      window.removeEventListener('drop', onDrop)
    }
  }, [loadFiles])

  const selectExample = (example: ExampleQuery) => {
    setSql(example.sql)
    setActiveExample(example.title)
    run(example.sql)
  }

  const previewTable = (name: string) => {
    const query = previewQuery(name)
    setSql(query)
    setActiveExample(null)
    setTab('results')
    run(query)
  }

  const removeTable = (name: string) => {
    db.dropTable(name)
    setTables(db.listTables())
  }

  const result = outcome?.kind === 'result' ? outcome.result : null
  const errorSpan = outcome?.kind === 'error' ? errorSpanFor(outcome, sql) : undefined

  return (
    <div className="min-h-screen">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-5 sm:px-6 lg:px-8">
          <div className="min-w-0">
            <h1 className="flex items-center gap-2.5 text-lg font-semibold tracking-tight">
              <svg viewBox="0 0 32 32" className="size-6" aria-hidden="true">
                <ellipse cx="16" cy="9" rx="8" ry="3" fill="none" stroke="#8b7bff" strokeWidth="2" />
                <path d="M8 9v14c0 1.7 3.6 3 8 3s8-1.3 8-3V9M8 16c0 1.7 3.6 3 8 3s8-1.3 8-3" fill="none" stroke="#8b7bff" strokeWidth="2" />
              </svg>
              tinysql
            </h1>
            <p className="mt-1 text-sm text-muted">A SQL engine written from scratch in TypeScript, running entirely in your browser.</p>
          </div>
          <nav className="flex items-center gap-2 text-sm">
            <a
              href="https://github.com/RodrigoGomesDev/tinysql"
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-border px-3 py-1.5 text-text transition hover:border-accent/60 hover:text-accent"
            >
              GitHub
            </a>
            <a
              href="https://rodrigogomesdev-com.vercel.app"
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-border px-3 py-1.5 text-text transition hover:border-accent/60 hover:text-accent"
            >
              Author
            </a>
          </nav>
        </div>
      </header>

      <main className="mx-auto grid max-w-7xl gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[300px_minmax(0,1fr)] lg:px-8 lg:py-8">
        <div className="flex min-w-0 flex-col gap-6 lg:col-start-2">
          <section className="rounded-xl border border-border bg-surface p-4 sm:p-5">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold">Query</h2>
              <div className="flex items-center gap-3">
                <span className="hidden text-xs text-muted sm:inline">
                  <kbd className="rounded border border-border px-1.5 py-0.5 font-mono text-[11px]">Ctrl</kbd> /{' '}
                  <kbd className="rounded border border-border px-1.5 py-0.5 font-mono text-[11px]">Cmd</kbd> +{' '}
                  <kbd className="rounded border border-border px-1.5 py-0.5 font-mono text-[11px]">Enter</kbd>
                </span>
                <button
                  type="button"
                  onClick={() => run(sql)}
                  className="rounded-lg bg-accent px-4 py-1.5 text-sm font-semibold text-bg transition hover:brightness-110 active:brightness-95"
                >
                  Run
                </button>
              </div>
            </div>
            <SqlEditor value={sql} onChange={setSql} onRun={() => run(sql)} errorSpan={errorSpan} />
          </section>

          <section className="min-w-0 rounded-xl border border-border bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
              <div role="tablist" className="flex rounded-lg bg-bg p-1 text-sm">
                {(['results', 'plan'] as const).map((t) => (
                  <button
                    key={t}
                    role="tab"
                    type="button"
                    aria-selected={tab === t}
                    onClick={() => setTab(t)}
                    className={`rounded-md px-3 py-1 font-medium transition ${tab === t ? 'bg-surface-2 text-text' : 'text-muted hover:text-text'}`}
                  >
                    {t === 'results' ? 'Results' : 'Query plan'}
                  </button>
                ))}
              </div>
              {result && (
                <p className="font-mono text-xs text-muted tabular-nums">
                  {result.rows.length.toLocaleString('en-US')} {result.rows.length === 1 ? 'row' : 'rows'} ·{' '}
                  {result.elapsedMs < 1 ? result.elapsedMs.toFixed(2) : result.elapsedMs.toFixed(1)} ms
                </p>
              )}
            </div>

            {outcome?.kind === 'error' && (
              <pre role="alert" className="scrollbar-thin m-4 overflow-x-auto rounded-lg border border-danger/40 bg-danger/5 p-4 font-mono text-[13px] leading-6 text-danger sm:m-5">
                {outcome.message}
              </pre>
            )}

            {result && tab === 'results' && <ResultsTable result={result} />}

            {result && tab === 'plan' && (
              <div>
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
                  <div className="flex rounded-lg bg-bg p-1 text-xs">
                    {[true, false].map((opt) => (
                      <button
                        key={String(opt)}
                        type="button"
                        onClick={() => setShowOptimized(opt)}
                        className={`rounded-md px-2.5 py-1 font-medium transition ${showOptimized === opt ? 'bg-surface-2 text-text' : 'text-muted hover:text-text'}`}
                      >
                        {opt ? 'Optimized' : 'Before optimization'}
                      </button>
                    ))}
                  </div>
                  <p className="text-xs text-muted">Read bottom-up: rows flow from the scans to the root.</p>
                </div>
                {showOptimized && result.plan.optimizations.length > 0 && (
                  <ul className="flex flex-wrap gap-2 border-b border-border px-4 py-3 sm:px-5">
                    {result.plan.optimizations.map((o, i) => (
                      <li key={i} className="rounded-md border border-accent/30 bg-accent/10 px-2 py-1 text-xs text-text">
                        {o}
                      </li>
                    ))}
                  </ul>
                )}
                <PlanTree node={showOptimized ? result.plan.optimized : result.plan.logical} />
              </div>
            )}
          </section>
        </div>

        <div className="lg:col-start-1 lg:row-start-1">
          <Sidebar
            tables={tables}
            sampleNames={SAMPLE_NAMES}
            examples={EXAMPLES}
            activeExample={activeExample}
            loadError={loadError}
            onFiles={(files) => void loadFiles(files)}
            onPreviewTable={previewTable}
            onRemoveTable={removeTable}
            onExample={selectExample}
          />
        </div>
      </main>

      <footer className="mx-auto max-w-7xl px-4 pb-10 text-xs text-muted sm:px-6 lg:px-8">
        Lexer, parser, planner, optimizer and executor are hand-written. No database or parser libraries.
      </footer>

      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-bg/80 p-6 backdrop-blur-sm">
          <div className="rounded-xl border-2 border-dashed border-accent/70 bg-surface px-10 py-8 text-center">
            <p className="text-base font-semibold">Drop CSV files to load them as tables</p>
            <p className="mt-1 text-sm text-muted">Everything stays in your browser.</p>
          </div>
        </div>
      )}
    </div>
  )
}
