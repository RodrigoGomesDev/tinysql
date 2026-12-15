import type { Span } from './types'

export type ErrorKind = 'syntax' | 'semantic' | 'runtime' | 'csv'

export interface SourcePosition {
  line: number
  column: number
}

export function positionAt(source: string, offset: number): SourcePosition {
  let line = 1
  let lineStart = 0
  const end = Math.min(offset, source.length)
  for (let i = 0; i < end; i++) {
    if (source.charCodeAt(i) === 10) {
      line++
      lineStart = i + 1
    }
  }
  return { line, column: end - lineStart + 1 }
}

/**
 * Error raised anywhere in the pipeline. When a span is known the error carries
 * the line/column and a two-line excerpt of the query with a caret under the problem.
 */
export class SqlError extends Error {
  readonly kind: ErrorKind
  readonly span: Span | undefined
  readonly line: number | undefined
  readonly column: number | undefined
  readonly excerpt: string | undefined

  constructor(kind: ErrorKind, message: string, span?: Span, source?: string) {
    super(message)
    this.name = 'SqlError'
    this.kind = kind
    this.span = span
    if (span && source !== undefined) {
      const pos = positionAt(source, span.start)
      this.line = pos.line
      this.column = pos.column
      this.excerpt = buildExcerpt(source, span, pos)
    }
  }

  /** Message prefixed with the location, followed by the caret excerpt when available. */
  format(): string {
    const label = KIND_LABEL[this.kind]
    if (this.line === undefined || this.column === undefined) return `${label}: ${this.message}`
    const head = `${label} at line ${this.line}, column ${this.column}: ${this.message}`
    return this.excerpt ? `${head}\n${this.excerpt}` : head
  }
}

const KIND_LABEL: Record<ErrorKind, string> = {
  syntax: 'Syntax error',
  semantic: 'Error',
  runtime: 'Runtime error',
  csv: 'CSV error',
}

function buildExcerpt(source: string, span: Span, pos: SourcePosition): string {
  const lineStart = source.lastIndexOf('\n', span.start - 1) + 1
  let lineEnd = source.indexOf('\n', span.start)
  if (lineEnd === -1) lineEnd = source.length
  const text = source.slice(lineStart, lineEnd).replace(/\t/g, ' ')
  const width = Math.max(1, Math.min(span.end, lineEnd) - span.start)
  const gutter = `${pos.line} | `
  return `${gutter}${text}\n${' '.repeat(gutter.length + pos.column - 1)}${'^'.repeat(width)}`
}
