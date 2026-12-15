import { describe, expect, test } from 'vitest'
import { fixtureDb, rows } from './helpers'

const db = fixtureDb()

describe('aggregates', () => {
  test('COUNT(*) counts rows; COUNT(col) skips NULLs', () => {
    expect(rows(db, 'SELECT COUNT(*), COUNT(age), COUNT(score) FROM people')).toEqual([[5, 4, 4]])
  })

  test('COUNT(DISTINCT ...) counts unique non-null values', () => {
    expect(rows(db, 'SELECT COUNT(DISTINCT city), COUNT(DISTINCT age) FROM people')).toEqual([[3, 3]])
  })

  test('SUM, AVG, MIN and MAX ignore NULLs', () => {
    expect(rows(db, 'SELECT SUM(age), AVG(age), MIN(age), MAX(age) FROM people')).toEqual([[123, 30.75, 25, 42]])
  })

  test('MIN and MAX work on text and dates', () => {
    expect(rows(db, 'SELECT MIN(name), MAX(placed_on) FROM people, orders')).toEqual([['Ana', '2024-03-09']])
  })

  test('aggregates over an empty input return one row with COUNT 0 and NULL elsewhere', () => {
    expect(rows(db, 'SELECT COUNT(*), SUM(age), AVG(age), MAX(age) FROM people WHERE id > 100')).toEqual([[0, null, null, null]])
  })

  test('GROUP BY over an empty input returns no rows', () => {
    expect(rows(db, 'SELECT city, COUNT(*) FROM people WHERE id > 100 GROUP BY city')).toEqual([])
  })

  test('GROUP BY produces one row per group, NULL forming its own group', () => {
    expect(rows(db, 'SELECT age, COUNT(*) AS n FROM people GROUP BY age ORDER BY age NULLS FIRST')).toEqual([
      [null, 1],
      [25, 2],
      [31, 1],
      [42, 1],
    ])
  })

  test('GROUP BY multiple keys and expressions', () => {
    expect(rows(db, 'SELECT city, active, COUNT(*) FROM people GROUP BY city, active ORDER BY city, active')).toEqual([
      ['Braga', false, 1],
      ['Lisbon', true, 2],
      ['Porto', false, 1],
      ['Porto', true, 1],
    ])
    expect(rows(db, "SELECT age >= 30 AS senior, COUNT(*) FROM people WHERE age IS NOT NULL GROUP BY age >= 30 ORDER BY 1")).toEqual([
      [false, 2],
      [true, 2],
    ])
  })

  test('GROUP BY accepts select aliases and positions', () => {
    expect(rows(db, "SELECT CASE WHEN age < 30 THEN 'young' ELSE 'other' END AS band, COUNT(*) FROM people GROUP BY band ORDER BY band")).toEqual([
      ['other', 3],
      ['young', 2],
    ])
    expect(rows(db, 'SELECT active, COUNT(*) FROM people GROUP BY 1 ORDER BY 1')).toEqual([
      [false, 2],
      [true, 3],
    ])
  })

  test('HAVING filters groups, including on aggregates not in the select list', () => {
    expect(rows(db, 'SELECT city FROM people GROUP BY city HAVING COUNT(*) > 1 ORDER BY city')).toEqual([['Lisbon'], ['Porto']])
    expect(rows(db, 'SELECT city, COUNT(*) FROM people GROUP BY city HAVING MAX(score) > 9')).toEqual([['Lisbon', 2]])
  })

  test('expressions can combine aggregates and group keys', () => {
    expect(rows(db, 'SELECT city, ROUND(SUM(score) / COUNT(*), 2) AS ratio FROM people GROUP BY city ORDER BY ratio DESC')).toEqual([
      ['Lisbon', 8.88],
      ['Braga', 6.5],
      ['Porto', 3.5],
    ])
  })

  test('ORDER BY an aggregate that is not selected', () => {
    expect(rows(db, 'SELECT city FROM people GROUP BY city ORDER BY COUNT(*) DESC, city')).toEqual([['Lisbon'], ['Porto'], ['Braga']])
  })

  test('aggregate expressions are computed once even when repeated', () => {
    const plan = db.query('SELECT COUNT(*), COUNT(*) + 1 FROM people HAVING COUNT(*) > 0').plan.optimized
    const aggregate = JSON.stringify(plan)
    expect(aggregate.match(/"value":"COUNT\(\*\)"/g)).toHaveLength(1)
  })
})
