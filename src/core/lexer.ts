import { sqlError, type ErrorCode, type ErrorParamsByCode } from './errors'
import type { Span } from './types'

export type TokenType =
  | 'keyword'
  | 'identifier'
  | 'number'
  | 'string'
  | 'operator'
  | 'punctuation'
  | 'comment'
  | 'error'
  | 'eof'

export interface Token {
  type: TokenType
  /** Normalized text: upper-case for keywords, unquoted for identifiers and strings. */
  value: string
  span: Span
}

export const KEYWORDS = new Set([
  'SELECT', 'DISTINCT', 'FROM', 'WHERE', 'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC',
  'LIMIT', 'OFFSET', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'ILIKE', 'BETWEEN',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'TRUE', 'FALSE', 'JOIN', 'INNER', 'LEFT', 'OUTER',
  'CROSS', 'ON', 'EXPLAIN', 'WITH', 'EXISTS',
])

/** `name` as it has to be written in a query: quoted when it is a keyword or not a plain word. */
export function quoteIdentifier(name: string): string {
  const plain = name !== '' && isIdentStart(name.charAt(0)) && [...name].every(isIdentPart) && !KEYWORDS.has(name.toUpperCase())
  return plain ? name : `"${name.replace(/"/g, '""')}"`
}

const OPERATORS = ['<>', '!=', '<=', '>=', '||', '=', '<', '>', '+', '-', '*', '/', '%']
const PUNCTUATION = new Set(['(', ')', ',', '.', ';'])

export interface TokenizeOptions {
  /**
   * Never throw: emit `error` tokens for invalid input and keep comments.
   * Used by the editor for syntax highlighting while the user is typing.
   */
  tolerant?: boolean
}

const isDigit = (c: string) => c >= '0' && c <= '9'
const isIdentStart = (c: string) => /[\p{L}_]/u.test(c)
const isIdentPart = (c: string) => /[\p{L}\p{M}\p{N}_$]/u.test(c)

export function tokenize(source: string, options: TokenizeOptions = {}): Token[] {
  const tolerant = options.tolerant ?? false
  const tokens: Token[] = []
  let i = 0

  const fail = <C extends ErrorCode>(code: C, params: ErrorParamsByCode[C], start: number, end: number): void => {
    if (!tolerant) throw sqlError('syntax', code, params, { start, end }, source)
    tokens.push({ type: 'error', value: source.slice(start, end), span: { start, end } })
  }

  while (i < source.length) {
    const c = source.charAt(i)
    const start = i

    if (/\s/.test(c)) {
      i++
      continue
    }

    if (c === '-' && source.charAt(i + 1) === '-') {
      while (i < source.length && source.charAt(i) !== '\n') i++
      if (tolerant) tokens.push({ type: 'comment', value: source.slice(start, i), span: { start, end: i } })
      continue
    }

    if (c === '/' && source.charAt(i + 1) === '*') {
      const close = source.indexOf('*/', i + 2)
      if (close === -1) {
        i = source.length
        fail('unterminated_block_comment', {}, start, start + 2)
        continue
      }
      i = close + 2
      if (tolerant) tokens.push({ type: 'comment', value: source.slice(start, i), span: { start, end: i } })
      continue
    }

    if (isDigit(c) || (c === '.' && isDigit(source.charAt(i + 1)))) {
      while (isDigit(source.charAt(i))) i++
      if (source.charAt(i) === '.' && isDigit(source.charAt(i + 1))) {
        i++
        while (isDigit(source.charAt(i))) i++
      } else if (source.charAt(i) === '.' && !isIdentStart(source.charAt(i + 1))) {
        i++
      }
      if (/[eE]/.test(source.charAt(i))) {
        let j = i + 1
        if (/[+-]/.test(source.charAt(j))) j++
        if (isDigit(source.charAt(j))) {
          i = j
          while (isDigit(source.charAt(i))) i++
        }
      }
      if (isIdentStart(source.charAt(i))) {
        while (isIdentPart(source.charAt(i))) i++
        fail('invalid_number', { text: source.slice(start, i) }, start, i)
        continue
      }
      tokens.push({ type: 'number', value: source.slice(start, i), span: { start, end: i } })
      continue
    }

    if (c === "'") {
      const result = readQuoted(source, i, "'")
      if (result === null) {
        i = source.length
        fail('unterminated_string', {}, start, start + 1)
        continue
      }
      i = result.end
      tokens.push({ type: 'string', value: result.value, span: { start, end: i } })
      continue
    }

    if (c === '"' || c === '`') {
      const result = readQuoted(source, i, c)
      if (result === null) {
        i = source.length
        fail('unterminated_quoted_identifier', {}, start, start + 1)
        continue
      }
      i = result.end
      if (result.value.length === 0) {
        fail('empty_quoted_identifier', {}, start, i)
        continue
      }
      tokens.push({ type: 'identifier', value: result.value, span: { start, end: i } })
      continue
    }

    if (isIdentStart(c)) {
      while (isIdentPart(source.charAt(i))) i++
      const word = source.slice(start, i)
      const upper = word.toUpperCase()
      tokens.push(
        KEYWORDS.has(upper)
          ? { type: 'keyword', value: upper, span: { start, end: i } }
          : { type: 'identifier', value: word.normalize('NFC'), span: { start, end: i } },
      )
      continue
    }

    const op = OPERATORS.find((o) => source.startsWith(o, i))
    if (op !== undefined) {
      i += op.length
      tokens.push({ type: 'operator', value: op === '!=' ? '<>' : op, span: { start, end: i } })
      continue
    }

    if (PUNCTUATION.has(c)) {
      i++
      tokens.push({ type: 'punctuation', value: c, span: { start, end: i } })
      continue
    }

    i++
    fail('unexpected_character', { char: c }, start, i)
  }

  tokens.push({ type: 'eof', value: '', span: { start: source.length, end: source.length } })
  return tokens
}

/** Reads a quoted run where the quote character is escaped by doubling it. */
function readQuoted(source: string, start: number, quote: string): { value: string; end: number } | null {
  let value = ''
  let i = start + 1
  while (i < source.length) {
    const c = source.charAt(i)
    if (c === quote) {
      if (source.charAt(i + 1) === quote) {
        value += quote
        i += 2
        continue
      }
      return { value, end: i + 1 }
    }
    value += c
    i++
  }
  return null
}
