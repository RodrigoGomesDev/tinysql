import { quoteIdentifier, type Span } from '../core'

export function previewQuery(table: string): string {
  return `SELECT *\nFROM ${quoteIdentifier(table)}\nLIMIT 100;`
}

/** The error underline belongs to the text that was run, not to whatever the editor holds now. */
export function errorSpanFor(error: { sql: string; span?: Span | undefined }, current: string): Span | undefined {
  return error.sql === current ? error.span : undefined
}
