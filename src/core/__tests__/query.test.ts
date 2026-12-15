import { describe, expect, test } from 'vitest'
import { fixtureDb, rows } from './helpers'

const db = fixtureDb()

describe('SELECT basics', () => {
  test('SELECT * returns every column in table order with inferred types', () => {
    const result = db.query('SELECT * FROM people')
    expect(result.columns).toEqual([
      { name: 'id', type: 'integer' },
      { name: 'name', type: 'text' },
      { name: 'age', type: 'integer' },
      { name: 'city', type: 'text' },
      { name: 'score', type: 'float' },
      { name: 'active', type: 'boolean' },
    ])
    expect(result.rows).toHaveLength(5)
    expect(result.rows[3]).toEqual([4, 'Davi', null, 'Porto', null, true])
  })

  test('computes expressions and names columns by alias or expression text', () => {
    const result = db.query('SELECT name, age + 1 AS next_age, age * 2 FROM people WHERE id = 1')
    expect(result.columns.map((c) => c.name)).toEqual(['name', 'next_age', 'age * 2'])
    expect(result.rows).toEqual([['Ana', 32, 62]])
  })

  test('identifiers are case-insensitive', () => {
    expect(rows(db, 'SELECT NAME FROM PEOPLE WHERE ID = 2')).toEqual([['Bruno']])
  })

  test('supports quoted identifiers', () => {
    expect(rows(db, 'SELECT "name" AS "Full Name" FROM people WHERE id = 1')).toEqual([['Ana']])
    expect(db.query('SELECT name AS "Full Name" FROM people').columns[0]?.name).toBe('Full Name')
  })

  test('selecting without FROM evaluates a single row', () => {
    expect(rows(db, "SELECT 1 AS one, 'two'")).toEqual([[1, 'two']])
  })
})

describe('WHERE', () => {
  test('filters with comparison and boolean logic', () => {
    expect(rows(db, "SELECT id FROM people WHERE city = 'Lisbon' OR age < 30 AND NOT active")).toEqual([[1], [2], [3], [5]])
  })

  test('NULL never satisfies a comparison', () => {
    expect(rows(db, 'SELECT id FROM people WHERE age > 0 OR age <= 0')).toHaveLength(4)
  })

  test('IS NULL, IN, BETWEEN and LIKE work in filters', () => {
    expect(rows(db, 'SELECT id FROM people WHERE score IS NULL')).toEqual([[4]])
    expect(rows(db, "SELECT id FROM people WHERE city IN ('Braga', 'Porto') AND id <> 4")).toEqual([[2], [5]])
    expect(rows(db, 'SELECT id FROM people WHERE age BETWEEN 25 AND 31')).toEqual([[1], [2], [5]])
    expect(rows(db, "SELECT id FROM people WHERE name LIKE '%a'")).toEqual([[1], [3], [5]])
  })

  test('boolean columns can be used directly as predicates', () => {
    expect(rows(db, 'SELECT id FROM people WHERE active')).toEqual([[1], [3], [4]])
  })

  test('dates stored as ISO strings compare chronologically', () => {
    expect(rows(db, "SELECT order_id FROM orders WHERE placed_on >= '2024-02-15'")).toEqual([[102], [103], [104]])
  })
})

describe('ORDER BY, LIMIT, OFFSET, DISTINCT', () => {
  test('sorts by multiple keys with mixed directions', () => {
    expect(rows(db, 'SELECT age, name FROM people WHERE age IS NOT NULL ORDER BY age DESC, name ASC')).toEqual([
      [42, 'Carla'],
      [31, 'Ana'],
      [25, 'Bruno'],
      [25, 'Eva'],
    ])
  })

  test('NULLs sort last ascending and first descending by default', () => {
    expect(rows(db, 'SELECT id FROM people ORDER BY age').map((r) => r[0])).toEqual([2, 5, 1, 3, 4])
    expect(rows(db, 'SELECT id FROM people ORDER BY age DESC').map((r) => r[0])).toEqual([4, 3, 1, 2, 5])
  })

  test('NULLS FIRST / NULLS LAST override the default', () => {
    expect(rows(db, 'SELECT id FROM people ORDER BY age NULLS FIRST').map((r) => r[0])).toEqual([4, 2, 5, 1, 3])
    expect(rows(db, 'SELECT id FROM people ORDER BY age DESC NULLS LAST').map((r) => r[0])).toEqual([3, 1, 2, 5, 4])
  })

  test('orders by alias, by position and by a column that is not selected', () => {
    expect(rows(db, 'SELECT name, score * 10 AS s FROM people WHERE score IS NOT NULL ORDER BY s').map((r) => r[0])).toEqual([
      'Eva', 'Bruno', 'Ana', 'Carla',
    ])
    expect(rows(db, 'SELECT name, age FROM people ORDER BY 2 DESC, 1 LIMIT 2')).toEqual([
      ['Davi', null],
      ['Carla', 42],
    ])
    const hidden = db.query('SELECT name FROM people ORDER BY score DESC NULLS LAST')
    expect(hidden.columns.map((c) => c.name)).toEqual(['name'])
    expect(hidden.rows.map((r) => r[0])).toEqual(['Carla', 'Ana', 'Bruno', 'Eva', 'Davi'])
  })

  test('sorting is stable for equal keys', () => {
    expect(rows(db, 'SELECT id FROM people ORDER BY active').map((r) => r[0])).toEqual([2, 5, 1, 3, 4])
  })

  test('LIMIT and OFFSET page through results', () => {
    expect(rows(db, 'SELECT id FROM people ORDER BY id LIMIT 2')).toEqual([[1], [2]])
    expect(rows(db, 'SELECT id FROM people ORDER BY id LIMIT 2 OFFSET 3')).toEqual([[4], [5]])
    expect(rows(db, 'SELECT id FROM people ORDER BY id OFFSET 4')).toEqual([[5]])
    expect(rows(db, 'SELECT id FROM people LIMIT 0')).toEqual([])
  })

  test('DISTINCT removes duplicate rows, treating NULLs as equal', () => {
    expect(rows(db, 'SELECT DISTINCT city FROM people ORDER BY city')).toEqual([['Braga'], ['Lisbon'], ['Porto']])
    expect(rows(db, 'SELECT DISTINCT age IS NULL FROM people')).toHaveLength(2)
    expect(rows(db, 'SELECT DISTINCT city, active FROM people')).toHaveLength(4)
  })
})

describe('EXPLAIN statement', () => {
  test('returns the optimized plan as text rows', () => {
    const result = db.query("EXPLAIN SELECT name FROM people WHERE city = 'Porto' ORDER BY name")
    expect(result.columns).toEqual([{ name: 'plan', type: 'text' }])
    const text = result.rows.map((r) => r[0]).join('\n')
    expect(text).toContain('Sort name ASC')
    expect(text).toContain("filter: people.city = 'Porto'")
  })
})
