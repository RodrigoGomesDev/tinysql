import { describe, expect, test } from 'vitest'
import { Database } from '../database'
import { SqlError } from '../errors'
import { formatPlan } from '../explain'
import { fixtureDb, rows, sampleDb } from './helpers'

const db = fixtureDb()
const unoptimized = { optimizer: { constantFolding: false, predicatePushdown: false, projectionPruning: false } }

/** Runs with and without the optimizer, which must agree. */
function both(sql: string) {
  const result = db.query(sql).rows
  expect(db.query(sql, unoptimized).rows).toEqual(result)
  return result
}

function code(sql: string): string | undefined {
  try {
    db.query(sql)
  } catch (error) {
    if (error instanceof SqlError) return error.code
    throw error
  }
  return undefined
}

describe('subqueries in FROM', () => {
  test('act as tables, with their own column names', () => {
    expect(both('SELECT t.city, t.n FROM (SELECT city, COUNT(*) AS n FROM people GROUP BY city) AS t WHERE t.n > 1 ORDER BY city')).toEqual([
      ['Lisbon', 2],
      ['Porto', 2],
    ])
    expect(both('SELECT * FROM (SELECT name FROM people ORDER BY age DESC NULLS LAST LIMIT 2) x')).toEqual([['Carla'], ['Ana']])
    expect(both('SELECT COUNT(*) FROM (SELECT DISTINCT city FROM people)')).toEqual([[3]])
  })

  test('join with tables and with each other', () => {
    const sql = `SELECT p.name, o.total FROM people p
      JOIN (SELECT person_id, SUM(amount) AS total FROM orders GROUP BY person_id) o ON o.person_id = p.id
      WHERE o.total > 20 ORDER BY o.total`
    expect(both(sql)).toEqual([['Ana', 30.5], ['Carla', 99.9]])
  })

  test('keep hidden sort columns out of the result', () => {
    expect(both('SELECT * FROM (SELECT name FROM people ORDER BY id DESC) s LIMIT 1')).toEqual([['Eva']])
    expect(both('SELECT name FROM (SELECT DISTINCT name, age FROM people ORDER BY age, name LIMIT 2) s')).toEqual([['Bruno'], ['Eva']])
  })
})

describe('common table expressions', () => {
  test('can be referenced, renamed and chained', () => {
    const sql = `WITH adults AS (SELECT id, name, age FROM people WHERE age > 26),
      named (who, years) AS (SELECT name, age FROM adults)
      SELECT who, years FROM named ORDER BY years`
    expect(both(sql)).toEqual([['Ana', 31], ['Carla', 42]])
  })

  test('can be referenced twice and take precedence over a table', () => {
    expect(both('WITH c AS (SELECT city FROM people) SELECT COUNT(*) FROM c a JOIN c b ON a.city = b.city')).toEqual([[9]])
    expect(both('WITH people AS (SELECT 1 AS one) SELECT * FROM people')).toEqual([[1]])
  })

  test('are visible inside subqueries', () => {
    expect(both('WITH m AS (SELECT MAX(age) AS top FROM people) SELECT name FROM people WHERE age = (SELECT top FROM m)')).toEqual([['Carla']])
  })
})

describe('subqueries in expressions', () => {
  test('scalar, correlated or not', () => {
    expect(both('SELECT name FROM people WHERE score > (SELECT AVG(score) FROM people) ORDER BY id')).toEqual([['Ana'], ['Carla']])
    expect(both('SELECT name, (SELECT SUM(amount) FROM orders o WHERE o.person_id = people.id) FROM people ORDER BY id')).toEqual([
      ['Ana', 30.5],
      ['Bruno', null],
      ['Carla', 99.9],
      ['Davi', null],
      ['Eva', null],
    ])
    expect(both('SELECT (SELECT name FROM people WHERE id = 99)')).toEqual([[null]])
  })

  test('EXISTS and NOT EXISTS', () => {
    expect(both('SELECT name FROM people p WHERE EXISTS (SELECT 1 FROM orders o WHERE o.person_id = p.id) ORDER BY id')).toEqual([
      ['Ana'],
      ['Bruno'],
      ['Carla'],
    ])
    expect(both('SELECT name FROM people p WHERE NOT EXISTS (SELECT * FROM orders WHERE person_id = p.id) ORDER BY id')).toEqual([['Davi'], ['Eva']])
  })

  test('IN follows SQL NULL rules', () => {
    expect(both('SELECT name FROM people WHERE id IN (SELECT person_id FROM orders) ORDER BY id')).toEqual([['Ana'], ['Bruno'], ['Carla']])
    expect(both('SELECT 2 IN (SELECT age FROM people), 2 NOT IN (SELECT age FROM people), 25 IN (SELECT age FROM people)')).toEqual([[null, null, true]])
    expect(both('SELECT NULL IN (SELECT age FROM people WHERE id > 99), NULL NOT IN (SELECT age FROM people WHERE id > 99)')).toEqual([[false, true]])
  })

  test('can reach two levels out', () => {
    const sql = `SELECT name FROM people p WHERE EXISTS (
      SELECT 1 FROM orders o WHERE o.person_id = p.id AND o.amount = (SELECT MAX(amount) FROM orders x WHERE x.person_id = p.id AND x.order_id >= o.order_id)
    ) ORDER BY p.id`
    expect(both(sql)).toEqual([['Ana'], ['Carla']])
  })

  test('work with grouping, HAVING, ORDER BY and JOIN ... ON', () => {
    expect(both('SELECT city, (SELECT COUNT(*) FROM people q WHERE q.city = p.city) FROM people p GROUP BY city ORDER BY city')).toEqual([
      ['Braga', 1],
      ['Lisbon', 2],
      ['Porto', 2],
    ])
    expect(both('SELECT city FROM people GROUP BY city HAVING COUNT(*) > (SELECT 1) ORDER BY city')).toEqual([['Lisbon'], ['Porto']])
    expect(both('SELECT name FROM people p ORDER BY (SELECT COUNT(*) FROM orders WHERE person_id = p.id) DESC, id LIMIT 2')).toEqual([['Ana'], ['Bruno']])
    expect(both('SELECT COUNT(*) FROM people p LEFT JOIN orders o ON o.person_id = p.id AND o.amount > (SELECT 15)')).toEqual([[5]])
  })

  test('reuse an alias of the same table name without clashing', () => {
    expect(both('SELECT id FROM people WHERE age = (SELECT MIN(age) FROM people) ORDER BY id')).toEqual([[2], [5]])
  })

  test('are rejected when they cannot produce one value', () => {
    expect(code('SELECT (SELECT id FROM people)')).toBe('scalar_subquery_rows')
    expect(code('SELECT (SELECT id, name FROM people)')).toBe('subquery_column_count')
    expect(code('SELECT 1 IN (SELECT id, name FROM people)')).toBe('subquery_column_count')
    expect(code('SELECT (SELECT MAX(p.age) FROM orders) FROM people p')).toBe('outer_aggregate')
    expect(code('WITH a AS (SELECT 1), a AS (SELECT 2) SELECT 1')).toBe('duplicate_cte')
    expect(code('WITH a (x, y) AS (SELECT 1) SELECT 1')).toBe('cte_column_count')
    expect(code('WITH a AS (SELECT nope FROM people) SELECT 1')).toBe('unknown_column')
    expect(code('SELECT city, (SELECT COUNT(*) FROM orders WHERE person_id = p.id) FROM people p GROUP BY city')).toBe('not_grouped')
    expect(code('SELECT name FROM people p WHERE EXISTS (SELECT 1 FROM orders o WHERE o.nope = p.id)')).toBe('unknown_table_column')
  })
})

describe('subquery execution', () => {
  const movies = sampleDb()

  test('runs an uncorrelated subquery once and a correlated one once per distinct value', () => {
    const once = movies.query('EXPLAIN ANALYZE SELECT title FROM movies WHERE runtime_min > (SELECT AVG(runtime_min) FROM movies)')
    expect(formatPlan(once.plan.optimized)).toMatch(/subquery 1: Project .*runs=1\)/)
    const perGenre = movies.query('SELECT title FROM movies m WHERE year = (SELECT MAX(year) FROM movies g WHERE g.genre = m.genre)')
    expect(formatPlan(perGenre.plan.optimized)).toMatch(/subquery 1 \(correlated on m\.genre\): Project .*runs=8\)/)
  })

  test('is not run by plain EXPLAIN', () => {
    const result = db.query('EXPLAIN SELECT (SELECT id FROM people)')
    expect(result.rows.map((r) => r[0]).join('\n')).toContain('(subquery 1)')
  })

  test('pushes a predicate on a subquery column down to its scan', () => {
    const result = db.query('WITH t AS (SELECT name AS who, city FROM people) SELECT who FROM t WHERE city = \'Lisbon\'')
    expect(result.rows).toEqual([['Ana'], ['Carla']])
    expect(formatPlan(result.plan.optimized)).toContain("filter: people.city = 'Lisbon'")
  })

  test('does not push a predicate below LIMIT', () => {
    expect(rows(db, "SELECT name FROM (SELECT name, city FROM people LIMIT 2) t WHERE city = 'Porto'")).toEqual([['Bruno']])
  })
})

describe('correlated equality lookups', () => {
  test('probe a hash index instead of scanning once per outer row', () => {
    const result = db.query('SELECT name FROM people p WHERE EXISTS (SELECT 1 FROM orders o WHERE o.person_id = p.id AND o.amount > 1) ORDER BY id')
    expect(result.rows).toEqual([['Ana'], ['Carla']])
    expect(formatPlan(result.plan.optimized)).toContain('index: o.person_id = p.id')
  })

  test('stay fast on large tables', () => {
    const large = new Database()
    const ids = Array.from({ length: 20_000 }, (_, i) => i)
    large.addTable({ name: 'a', columns: [{ name: 'id', type: 'integer' }], rows: ids.map((i) => [i]) })
    large.addTable({ name: 'b', columns: [{ name: 'a_id', type: 'integer' }], rows: ids.map((i) => [i * 2]) })
    // 200 million row visits without the index: far beyond the test timeout.
    expect(rows(large, 'SELECT COUNT(*) FROM a WHERE NOT EXISTS (SELECT 1 FROM b WHERE b.a_id = a.id)')).toEqual([[10_000]])
  })
})
