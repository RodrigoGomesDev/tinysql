import { useMemo, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { tokenize, type Span, type Token } from '../../core'

interface SqlEditorProps {
  value: string
  onChange: (value: string) => void
  onRun: () => void
  errorSpan?: Span | undefined
}

const TOKEN_CLASS: Partial<Record<Token['type'], string>> = {
  keyword: 'text-accent font-medium',
  string: 'text-syntax-string',
  number: 'text-syntax-number',
  comment: 'text-muted italic',
  operator: 'text-muted',
  punctuation: 'text-muted',
  error: 'text-danger',
}

/**
 * A plain textarea layered over a highlighted <pre>. Highlighting uses the engine's own
 * lexer in tolerant mode, so the editor and the parser always agree on what a token is.
 */
export function SqlEditor({ value, onChange, onRun, errorSpan }: SqlEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const preRef = useRef<HTMLPreElement>(null)

  const highlighted = useMemo(() => highlight(value, errorSpan), [value, errorSpan])

  const syncScroll = () => {
    const ta = textareaRef.current
    const pre = preRef.current
    if (ta && pre) {
      pre.scrollTop = ta.scrollTop
      pre.scrollLeft = ta.scrollLeft
    }
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      onRun()
      return
    }
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault()
      const ta = e.currentTarget
      const { selectionStart, selectionEnd } = ta
      const next = `${value.slice(0, selectionStart)}  ${value.slice(selectionEnd)}`
      onChange(next)
      requestAnimationFrame(() => {
        ta.selectionStart = ta.selectionEnd = selectionStart + 2
      })
    }
  }

  const shared = 'm-0 border-0 p-4 font-mono text-[13px] leading-6 whitespace-pre tracking-normal sm:text-sm sm:leading-6'

  return (
    <div className="relative h-60 overflow-hidden rounded-lg bg-bg ring-1 ring-border focus-within:ring-accent/60 sm:h-64">
      <pre ref={preRef} aria-hidden="true" className={`${shared} pointer-events-none absolute inset-0 overflow-hidden text-text`}>
        {highlighted}
        {'\n'}
      </pre>
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        onScroll={syncScroll}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        wrap="off"
        aria-label="SQL query"
        className={`${shared} scrollbar-thin absolute inset-0 h-full w-full resize-none overflow-auto bg-transparent text-transparent caret-text outline-none`}
      />
    </div>
  )
}

function highlight(source: string, errorSpan?: Span): ReactNode[] {
  const tokens = tokenize(source, { tolerant: true }).filter((t) => t.type !== 'eof')
  const out: ReactNode[] = []
  let cursor = 0
  tokens.forEach((token, index) => {
    const { start, end } = token.span
    if (start > cursor) out.push(source.slice(cursor, start))
    let className = TOKEN_CLASS[token.type] ?? ''
    if (token.type === 'identifier' && source.slice(end).trimStart().startsWith('(')) className = 'text-syntax-function'
    const isError = errorSpan !== undefined && start < Math.max(errorSpan.end, errorSpan.start + 1) && end > errorSpan.start
    if (isError) className += ' underline decoration-danger decoration-wavy underline-offset-4'
    out.push(
      <span key={index} className={className}>
        {source.slice(start, end)}
      </span>,
    )
    cursor = end
  })
  if (cursor < source.length) out.push(source.slice(cursor))
  return out
}
