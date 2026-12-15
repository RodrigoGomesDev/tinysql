import { describe, expect, test } from 'vitest'
import { SqlError } from '../errors'
import { tokenize } from '../lexer'

const kinds = (sql: string) => tokenize(sql).map((t) => `${t.type}:${t.value}`)

describe('lexer', () => {
  test('classifies keywords case-insensitively and upper-cases them', () => {
    expect(kinds('select Name from t')).toEqual(['keyword:SELECT', 'identifier:Name', 'keyword:FROM', 'identifier:t', 'eof:'])
  })

  test('reads integers, decimals and exponents', () => {
    expect(kinds('1 2.5 .5 3e2 4.1E-1')).toEqual(['number:1', 'number:2.5', 'number:.5', 'number:3e2', 'number:4.1E-1', 'eof:'])
  })

  test('unescapes doubled quotes in string literals', () => {
    expect(tokenize("'it''s'")[0]).toMatchObject({ type: 'string', value: "it's" })
  })

  test('supports double-quoted and backtick identifiers with spaces', () => {
    expect(kinds('"first name" `last name`')).toEqual(['identifier:first name', 'identifier:last name', 'eof:'])
  })

  test('recognises multi-character operators and normalizes != to <>', () => {
    expect(kinds('a<=b>=c<>d!=e||f')).toEqual([
      'identifier:a', 'operator:<=', 'identifier:b', 'operator:>=', 'identifier:c', 'operator:<>',
      'identifier:d', 'operator:<>', 'identifier:e', 'operator:||', 'identifier:f', 'eof:',
    ])
  })

  test('skips line and block comments', () => {
    expect(kinds('SELECT -- hi\n1 /* multi\nline */ + 2')).toEqual(['keyword:SELECT', 'number:1', 'operator:+', 'number:2', 'eof:'])
  })

  test('records source spans for every token', () => {
    const [select, one] = tokenize('SELECT  42')
    expect(select?.span).toEqual({ start: 0, end: 6 })
    expect(one?.span).toEqual({ start: 8, end: 10 })
  })

  test('throws a positioned error on unexpected characters', () => {
    expect(() => tokenize('SELECT 1 # 2')).toThrowError(/Unexpected character '#'/)
    try {
      tokenize('SELECT\n  @')
    } catch (e) {
      expect(e).toBeInstanceOf(SqlError)
      expect((e as SqlError).line).toBe(2)
      expect((e as SqlError).column).toBe(3)
    }
  })

  test('rejects unterminated strings and comments', () => {
    expect(() => tokenize("SELECT 'abc")).toThrowError(/Unterminated string literal/)
    expect(() => tokenize('SELECT /* oops')).toThrowError(/Unterminated block comment/)
    expect(() => tokenize('SELECT "abc')).toThrowError(/Unterminated quoted identifier/)
  })

  test('rejects numbers glued to identifiers', () => {
    expect(() => tokenize('SELECT 12abc')).toThrowError(/Invalid number '12abc'/)
  })

  test('tolerant mode never throws and keeps comments for highlighting', () => {
    const tokens = tokenize("SELECT 'open -- x\n", { tolerant: true })
    expect(tokens.map((t) => t.type)).toContain('error')
    const withComment = tokenize('SELECT 1 -- note', { tolerant: true })
    expect(withComment.some((t) => t.type === 'comment' && t.value === '-- note')).toBe(true)
    expect(() => tokenize('SELECT # $ ?', { tolerant: true })).not.toThrow()
  })
})
