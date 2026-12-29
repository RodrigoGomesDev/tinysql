import { sqlError } from './errors'
import type { ColumnDef, ColumnType, Row, Table, Value } from './types'

export interface CsvParseOptions {
  delimiter?: string
}

/**
 * RFC 4180 style parser: quoted fields may contain delimiters, doubled quotes and
 * line breaks. Returns raw string records; `null` marks a field that was empty and unquoted.
 */
export function parseCsvRecords(text: string, options: CsvParseOptions = {}): (string | null)[][] {
  const delimiter = options.delimiter ?? ','
  const records: (string | null)[][] = []
  let record: (string | null)[] = []
  let field = ''
  let quoted = false
  let line = 1
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0

  const endField = () => {
    record.push(field === '' && !quoted ? null : field)
    field = ''
    quoted = false
  }
  const endRecord = () => {
    endField()
    const blank = record.length === 1 && record[0] === null
    if (!blank) records.push(record)
    record = []
  }

  while (i < text.length) {
    const c = text.charAt(i)
    if (c === '"' && field === '' && !quoted) {
      const quoteLine = line
      quoted = true
      i++
      for (;;) {
        if (i >= text.length) throw sqlError('csv', 'csv_unterminated_quote', { line: quoteLine })
        const q = text.charAt(i)
        if (q === '"') {
          if (text.charAt(i + 1) === '"') {
            field += '"'
            i += 2
            continue
          }
          i++
          break
        }
        if (q === '\n') line++
        field += q
        i++
      }
      const next = text.charAt(i)
      if (i < text.length && next !== delimiter && next !== '\n' && next !== '\r') {
        throw sqlError('csv', 'csv_unexpected_after_quote', { char: next, line })
      }
      continue
    }
    if (c === delimiter) {
      endField()
      i++
      continue
    }
    if (c === '\r' || c === '\n') {
      endRecord()
      line++
      i += c === '\r' && text.charAt(i + 1) === '\n' ? 2 : 1
      continue
    }
    field += c
    i++
  }
  if (field !== '' || quoted || record.length > 0) endRecord()
  return records
}

const INTEGER_RE = /^[+-]?\d+$/
const FLOAT_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/
const LEADING_ZERO_RE = /^[+-]?0\d/
const BOOLEAN_RE = /^(true|false)$/i
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/

/** Picks the narrowest type that every non-null sample satisfies. */
export function inferColumnType(values: (string | null)[]): ColumnType {
  const present = values.filter((v): v is string => v !== null).map((v) => v.trim())
  if (present.length === 0) return 'text'
  // Codes such as "01310" and integers beyond double precision would be altered as numbers.
  const altered = (v: string) => LEADING_ZERO_RE.test(v) || (INTEGER_RE.test(v) && !Number.isSafeInteger(Number(v)))
  if (present.every((v) => FLOAT_RE.test(v))) {
    if (present.some(altered)) return 'text'
    return present.every((v) => INTEGER_RE.test(v)) ? 'integer' : 'float'
  }
  if (present.every((v) => BOOLEAN_RE.test(v))) return 'boolean'
  if (present.every((v) => DATE_RE.test(v) && !Number.isNaN(Date.parse(v.slice(0, 10))))) return 'date'
  return 'text'
}

export function convertValue(raw: string | null, type: ColumnType): Value {
  if (raw === null) return null
  switch (type) {
    case 'integer':
    case 'float':
      return Number(raw.trim())
    case 'boolean':
      return raw.trim().toLowerCase() === 'true'
    case 'date':
      return raw.trim()
    default:
      return raw
  }
}

/** Turns a file name such as "My Movies (2024).csv" into a usable table name: "my_movies_2024". */
export function tableNameFromFile(fileName: string): string {
  const base = fileName.replace(/\.[^.]*$/, '')
  let name = base
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_]+/gu, '_')
    .replace(/^_+|_+$/g, '')
  if (name === '') name = 'table'
  if (/^\d/.test(name)) name = `t_${name}`
  return name
}

function uniqueHeaders(raw: (string | null)[]): string[] {
  const taken = new Set<string>()
  return raw.map((h, index) => {
    const base = (h ?? '').trim().normalize('NFC') || `column_${index + 1}`
    let name = base
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}_${n}`
    taken.add(name.toLowerCase())
    return name
  })
}

/** Parses CSV text with a header row into a typed in-memory table. */
export function csvToTable(name: string, text: string, options: CsvParseOptions = {}): Table {
  const records = parseCsvRecords(text, options)
  const header = records[0]
  if (!header) throw sqlError('csv', 'csv_empty', {})
  const names = uniqueHeaders(header)
  const width = names.length
  const body = records.slice(1)

  body.forEach((record, index) => {
    if (record.length > width) {
      throw sqlError('csv', 'csv_field_count', { record: index + 2, fields: record.length, expected: width })
    }
  })

  const columns: ColumnDef[] = names.map((columnName, c) => ({
    name: columnName,
    type: inferColumnType(body.map((r) => r[c] ?? null)),
  }))
  const rows: Row[] = body.map((record) => columns.map((col, c) => convertValue(record[c] ?? null, col.type)))
  return { name, columns, rows }
}
