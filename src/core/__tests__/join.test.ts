import { describe, expect, test } from 'vitest'
import { fixtureDb, rows } from './helpers'

const db = fixtureDb()

describe('joins', () => {
  test('INNER JOIN keeps only matching pairs', () => {
    expect(rows(db, 'SELECT p.name, o.order_id FROM people p JOIN orders o ON o.person_id = p.id ORDER BY o.order_id')).toEqual([
      ['Ana', 100],
      ['Ana', 101],
      ['Carla', 102],
      ['Bruno', 104],
    ])
  })

  test('LEFT JOIN keeps unmatched left rows padded with NULLs', () => {
    expect(rows(db, 'SELECT p.name, o.order_id FROM people p LEFT JOIN orders o ON p.id = o.person_id WHERE o.order_id IS NULL ORDER BY p.name')).toEqual([
      ['Davi', null],
      ['Eva', null],
    ])
  })

  test('LEFT JOIN condition on the right side filters matches but keeps every left row', () => {
    const result = rows(db, 'SELECT p.id, o.order_id FROM people p LEFT JOIN orders o ON o.person_id = p.id AND o.amount > 15 ORDER BY p.id')
    expect(result).toEqual([
      [1, 100],
      [2, null],
      [3, 102],
      [4, null],
      [5, null],
    ])
  })

  test('LEFT JOIN with a WHERE on the right side behaves like an inner filter', () => {
    expect(rows(db, 'SELECT p.id FROM people p LEFT JOIN orders o ON o.person_id = p.id WHERE o.amount > 15 ORDER BY p.id')).toEqual([[1], [3]])
  })

  test('joins with a non-equality residual condition', () => {
    expect(rows(db, "SELECT o.order_id FROM people p JOIN orders o ON o.person_id = p.id AND o.placed_on > '2024-02-01' ORDER BY 1")).toEqual([
      [101],
      [102],
      [104],
    ])
  })

  test('a join without equality falls back to a nested loop', () => {
    const result = db.query('SELECT p.id, o.order_id FROM people p JOIN orders o ON o.amount > p.age')
    expect(result.rows).toEqual([
      [1, 102],
      [2, 102],
      [3, 102],
      [5, 102],
    ])
    expect(result.plan.optimized.children[0]?.operator).toBe('NestedLoopJoin')
  })

  test('CROSS JOIN and comma joins produce the cartesian product', () => {
    expect(rows(db, 'SELECT COUNT(*) FROM people CROSS JOIN orders')).toEqual([[25]])
    expect(rows(db, 'SELECT COUNT(*) FROM people, orders')).toEqual([[25]])
  })

  test('NULL keys never match in a hash join', () => {
    db.loadCsv('a.csv', 'k\n1\n\n')
    db.loadCsv('b.csv', 'k\n1\n\n')
    expect(rows(db, 'SELECT COUNT(*) FROM a JOIN b ON a.k = b.k')).toEqual([[1]])
  })

  test('self joins work with distinct aliases', () => {
    expect(rows(db, 'SELECT a.name, b.name FROM people a JOIN people b ON a.age = b.age AND a.id < b.id')).toEqual([['Bruno', 'Eva']])
  })

  test('three-way joins and qualified star', () => {
    const result = db.query('SELECT o.*, x.name FROM orders o JOIN people x ON x.id = o.person_id JOIN people y ON y.id = x.id WHERE o.order_id = 100')
    expect(result.columns.map((c) => c.name)).toEqual(['order_id', 'person_id', 'amount', 'placed_on', 'name'])
    expect(result.rows).toEqual([[100, 1, 20.5, '2024-01-03', 'Ana']])
  })

  test('aggregating over a join', () => {
    expect(rows(db, 'SELECT p.name, SUM(o.amount) AS total FROM people p JOIN orders o ON o.person_id = p.id GROUP BY p.name ORDER BY total DESC NULLS LAST')).toEqual([
      ['Carla', 99.9],
      ['Ana', 30.5],
      ['Bruno', null],
    ])
  })
})
