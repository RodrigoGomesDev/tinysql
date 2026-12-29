import { describe, expect, test } from 'vitest'
import type { Expr, SelectStatement } from '../ast'
import { SqlError } from '../errors'
import { parse } from '../parser'

const select = (sql: string) => parse(sql) as SelectStatement
const whereOf = (sql: string) => select(`SELECT * FROM t WHERE ${sql}`).where as Expr

/** Compact S-expression rendering so precedence is easy to assert. */
function show(e: Expr): string {
  switch (e.kind) {
    case 'literal':
      return JSON.stringify(e.value)
    case 'column':
      return e.table ? `${e.table}.${e.name}` : e.name
    case 'unary':
      return `(${e.op} ${show(e.operand)})`
    case 'binary':
      return `(${show(e.left)} ${e.op} ${show(e.right)})`
    case 'isNull':
      return `(${show(e.operand)} IS${e.negated ? ' NOT' : ''} NULL)`
    case 'like':
      return `(${show(e.operand)} ${e.negated ? 'NOT ' : ''}LIKE ${show(e.pattern)})`
    case 'in':
      return `(${show(e.operand)} ${e.negated ? 'NOT ' : ''}IN [${e.list.map(show).join(' ')}])`
    case 'between':
      return `(${show(e.operand)} ${e.negated ? 'NOT ' : ''}BETWEEN ${show(e.low)} ${show(e.high)})`
    case 'case':
      return `(CASE ${e.whens.map((w) => `${show(w.when)}->${show(w.then)}`).join(' ')} ELSE ${e.else ? show(e.else) : 'null'})`
    case 'call':
      return `${e.name}(${e.distinct ? 'DISTINCT ' : ''}${e.star ? '*' : e.args.map(show).join(' ')})`
    case 'subquery':
      return '(SELECT)'
    case 'exists':
      return 'EXISTS(SELECT)'
    case 'inQuery':
      return `(${show(e.operand)} ${e.negated ? 'NOT ' : ''}IN (SELECT))`
  }
}

describe('parser: subqueries', () => {
  test.each([
    ['(SELECT 1) + 1', '((SELECT) + 1)'],
    ['((SELECT 1))', '(SELECT)'],
    ['NOT EXISTS (SELECT 1)', '(NOT EXISTS(SELECT))'],
    ['a NOT IN (WITH x AS (SELECT 1) SELECT * FROM x)', '(a NOT IN (SELECT))'],
    ['a IN ((SELECT 1), 2)', '(a IN [(SELECT) 2])'],
  ])('%s', (sql, expected) => {
    expect(show(whereOf(sql))).toBe(expected)
  })

  test('parses WITH and subqueries in FROM', () => {
    const s = select('WITH a (x) AS (SELECT 1), b AS (SELECT * FROM a) SELECT * FROM (SELECT * FROM b) AS s, b')
    expect(s.with.map((c) => [c.name, c.columns])).toEqual([['a', ['x']], ['b', null]])
    expect(s.from).toMatchObject({ name: '', alias: 's', query: { kind: 'select' } })
    expect(s.joins[0]?.table).toMatchObject({ name: 'b', query: null })
  })
})

describe('parser: statement structure', () => {
  test('parses every clause of a full SELECT', () => {
    const s = select(
      'SELECT DISTINCT a, b AS bee FROM t WHERE a > 1 GROUP BY a, b HAVING COUNT(*) > 1 ORDER BY a DESC, b LIMIT 10 OFFSET 5;',
    )
    expect(s.distinct).toBe(true)
    expect(s.items).toHaveLength(2)
    expect(s.items[1]).toMatchObject({ kind: 'expr', alias: 'bee' })
    expect(s.from).toMatchObject({ name: 't', alias: null })
    expect(s.groupBy).toHaveLength(2)
    expect(s.having).not.toBeNull()
    expect(s.orderBy.map((o) => o.desc)).toEqual([true, false])
    expect(s.limit).toBe(10)
    expect(s.offset).toBe(5)
  })

  test('accepts implicit aliases for columns and tables', () => {
    const s = select('SELECT m.title name FROM movies m')
    expect(s.items[0]).toMatchObject({ alias: 'name' })
    expect(s.from).toMatchObject({ name: 'movies', alias: 'm' })
  })

  test('parses star and qualified star', () => {
    const s = select('SELECT *, m.* FROM movies m')
    expect(s.items).toEqual([
      expect.objectContaining({ kind: 'star', table: null }),
      expect.objectContaining({ kind: 'star', table: 'm' }),
    ])
  })

  test('parses INNER, LEFT OUTER, CROSS and comma joins', () => {
    const s = select('SELECT * FROM a JOIN b ON a.id = b.id LEFT OUTER JOIN c ON c.id = a.id CROSS JOIN d, e')
    expect(s.joins.map((j) => j.type)).toEqual(['inner', 'left', 'cross', 'cross'])
    expect(s.joins[2]?.on).toBeNull()
  })

  test('allows SELECT without FROM', () => {
    expect(select('SELECT 1 + 1').from).toBeNull()
  })

  test('parses NULLS FIRST / LAST as contextual words', () => {
    const s = select('SELECT a FROM t ORDER BY a NULLS FIRST, b DESC NULLS LAST')
    expect(s.orderBy.map((o) => o.nullsFirst)).toEqual([true, false])
  })

  test('does not reserve words like first, last or year as column names', () => {
    expect(() => parse('SELECT first, last, year FROM t ORDER BY last')).not.toThrow()
  })

  test('wraps EXPLAIN statements', () => {
    expect(parse('EXPLAIN SELECT 1')).toMatchObject({ kind: 'explain', analyze: false, statement: { kind: 'select' } })
  })

  test('marks EXPLAIN ANALYZE, in any letter case', () => {
    expect(parse('EXPLAIN ANALYZE SELECT 1')).toMatchObject({ kind: 'explain', analyze: true, statement: { kind: 'select' } })
    expect(parse('explain analyze select 1')).toMatchObject({ kind: 'explain', analyze: true })
  })

  test('still accepts analyze as a column name after EXPLAIN', () => {
    expect(parse('EXPLAIN SELECT analyze FROM t')).toMatchObject({ kind: 'explain', analyze: false })
  })

  test('rejects EXPLAIN ANALYZE without a SELECT', () => {
    expect(() => parse('EXPLAIN ANALYZE')).toThrow()
  })
})

describe('parser: expressions', () => {
  test.each([
    ['1 + 2 * 3', '(1 + (2 * 3))'],
    ['(1 + 2) * 3', '((1 + 2) * 3)'],
    ['a - b - c', '((a - b) - c)'],
    ['a OR b AND c', '(a OR (b AND c))'],
    ['NOT a = 1 AND b', '((NOT (a = 1)) AND b)'],
    ['-a * 2', '((- a) * 2)'],
    ["a || 'x' = 'yx'", '((a || "x") = "yx")'],
    ['a % 2 = 0', '((a % 2) = 0)'],
  ])('precedence: %s', (input, expected) => {
    expect(show(whereOf(input))).toBe(expected)
  })

  test.each([
    ['a IS NULL', '(a IS NULL)'],
    ['a IS NOT NULL', '(a IS NOT NULL)'],
    ["a LIKE 'x%'", '(a LIKE "x%")'],
    ["a NOT LIKE 'x%'", '(a NOT LIKE "x%")'],
    ['a IN (1, 2, 3)', '(a IN [1 2 3])'],
    ['a NOT IN (1)', '(a NOT IN [1])'],
    ['a BETWEEN 1 AND 5 AND b', '((a BETWEEN 1 5) AND b)'],
    ['a NOT BETWEEN 1 + 1 AND 5', '(a NOT BETWEEN (1 + 1) 5)'],
  ])('predicate: %s', (input, expected) => {
    expect(show(whereOf(input))).toBe(expected)
  })

  test('parses searched and simple CASE', () => {
    expect(show(whereOf("CASE WHEN a > 1 THEN 'big' ELSE 'small' END = 'big'"))).toBe(
      '((CASE (a > 1)->"big" ELSE "small") = "big")',
    )
    const simple = whereOf("CASE a WHEN 1 THEN 'one' END IS NULL")
    expect(simple.kind === 'isNull' && simple.operand.kind === 'case' && simple.operand.operand !== null).toBe(true)
  })

  test('parses function calls, COUNT(*) and COUNT(DISTINCT ...)', () => {
    const s = select('SELECT lower(name), COUNT(*), count(DISTINCT city) FROM t')
    const exprs = s.items.map((i) => (i.kind === 'expr' ? show(i.expr) : '*'))
    expect(exprs).toEqual(['LOWER(name)', 'COUNT(*)', 'COUNT(DISTINCT city)'])
  })

  test('parses literals: strings, booleans, NULL, qualified columns', () => {
    expect(show(whereOf("t.a = 'x' OR b = TRUE OR c = NULL OR d = FALSE"))).toBe(
      '((((t.a = "x") OR (b = true)) OR (c = null)) OR (d = false))',
    )
  })
})

describe('parser: errors', () => {
  const syntaxError = (sql: string) => {
    try {
      parse(sql)
    } catch (e) {
      if (e instanceof SqlError) return e
      throw e
    }
    throw new Error('expected a syntax error')
  }

  test('reports missing expressions with position and caret', () => {
    const e = syntaxError('SELECT a,\n  FROM t')
    expect(e.message).toBe('Expected an expression but found keyword FROM')
    expect([e.line, e.column]).toEqual([2, 3])
    expect(e.format()).toBe(
      "Syntax error at line 2, column 3: Expected an expression but found keyword FROM\n2 |   FROM t\n      ^^^^",
    )
  })

  test.each([
    ['', /Empty query/],
    ['SELEC 1', /Expected SELECT but found 'SELEC'/],
    ['SELECT 1 FROM', /Expected table name but found end of input/],
    ['SELECT * FROM t WHERE', /Expected an expression but found end of input/],
    ['SELECT * FROM t ORDER a', /Expected BY but found 'a'/],
    ['SELECT * FROM t LIMIT -1', /LIMIT expects a non-negative integer/],
    ['SELECT * FROM t LIMIT 1.5', /LIMIT expects a non-negative integer/],
    ['SELECT (1 + 2', /Expected '\)' but found end of input/],
    ['SELECT * FROM a JOIN b', /Expected ON but found end of input/],
    ['SELECT CASE END', /Expected WHEN in CASE expression/],
    ['SELECT CASE WHEN 1 THEN 2', /Expected END but found end of input/],
    ['SELECT SUM(*) FROM t', /'\*' is only allowed in COUNT\(\*\)/],
    ['SELECT 1 2 3', /Unexpected '2' after end of statement/],
    ['SELECT * FROM t WHERE a = SELECT 1', /Expected an expression but found keyword SELECT/],
    ['SELECT a FROM t ORDER BY a NULLS MIDDLE', /Expected FIRST or LAST/],
    ['SELECT a AS FROM t', /Expected alias after AS/],
  ])('%s', (sql, message) => {
    expect(syntaxError(sql).message).toMatch(message)
  })

  test('points the caret at end of input when the query stops early', () => {
    const e = syntaxError('SELECT 1 +')
    expect(e.column).toBe(11)
    expect(e.excerpt).toBe('1 | SELECT 1 +\n              ^')
  })
})
