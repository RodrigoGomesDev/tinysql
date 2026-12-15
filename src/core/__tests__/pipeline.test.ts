import { describe, expect, test } from 'vitest'
import { formatPlan } from '../explain'
import { sampleDb } from './helpers'

const db = sampleDb()

describe('end-to-end on the bundled sample datasets', () => {
  test('loads all three CSV files with the expected schemas', () => {
    expect(db.tableNames().sort()).toEqual(['countries', 'movies', 'ratings'])
    const movies = db.getTable('movies')
    expect(movies?.columns.map((c) => `${c.name}:${c.type}`)).toEqual([
      'id:integer', 'title:text', 'year:integer', 'release_date:date', 'genre:text', 'director:text',
      'country_code:text', 'runtime_min:integer', 'budget_musd:float', 'streaming:boolean',
    ])
    expect(movies?.rows.length).toBeGreaterThan(100)
    expect(movies?.rows.some((r) => typeof r[1] === 'string' && r[1].includes(','))).toBe(true)
  })

  test('top-rated movies: join, group, having, order, limit', () => {
    const result = db.query(`
      SELECT m.title, ROUND(AVG(r.score), 2) AS avg_score, COUNT(*) AS votes
      FROM movies m
      JOIN ratings r ON r.movie_id = m.id
      GROUP BY m.title
      HAVING COUNT(*) >= 3
      ORDER BY avg_score DESC, m.title
      LIMIT 10`)
    expect(result.columns.map((c) => c.name)).toEqual(['title', 'avg_score', 'votes'])
    expect(result.rows).toHaveLength(10)
    const scores = result.rows.map((r) => r[1] as number)
    expect([...scores].sort((a, b) => b - a)).toEqual(scores)
    expect(result.rows.every((r) => (r[2] as number) >= 3)).toBe(true)
  })

  test('aggregates agree with a straightforward JavaScript computation', () => {
    const ratings = db.getTable('ratings')?.rows ?? []
    const expected = ratings.reduce((sum, r) => sum + (r[2] as number), 0) / ratings.length
    const [[avg]] = db.query('SELECT AVG(score) FROM ratings').rows as [[number]]
    expect(avg).toBeCloseTo(expected, 10)
  })

  test('LEFT JOIN anti-join finds movies without ratings', () => {
    const anti = db.query('SELECT m.id FROM movies m LEFT JOIN ratings r ON r.movie_id = m.id WHERE r.movie_id IS NULL').rows
    const rated = new Set((db.getTable('ratings')?.rows ?? []).map((r) => r[0]))
    const expected = (db.getTable('movies')?.rows ?? []).filter((m) => !rated.has(m[0])).map((m) => [m[0]])
    expect(anti).toEqual(expected)
    expect(anti.length).toBeGreaterThan(0)
  })

  test('three-table join with pushdown produces the expected plan shape', () => {
    const result = db.query(`
      SELECT c.continent, COUNT(DISTINCT m.id) AS movies, ROUND(AVG(r.score), 2) AS avg_score
      FROM movies m
      JOIN countries c ON c.code = m.country_code
      JOIN ratings r ON r.movie_id = m.id
      WHERE m.year >= 2000 AND c.population_millions > 10
      GROUP BY c.continent
      ORDER BY movies DESC`)
    const text = formatPlan(result.plan.optimized)
    expect(text).toMatch(/Scan movies AS m .*\n.*\n\s+filter: m.year >= 2000/)
    expect(text).toMatch(/Scan countries AS c .*\n.*\n\s+filter: c.population_millions > 10/)
    expect(result.rows.length).toBeGreaterThan(2)
    expect(result.plan.optimized.rows).toBe(result.rows.length)
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
  })

  test('CASE buckets, string functions and LIKE over real data', () => {
    const result = db.query(`
      SELECT CASE WHEN runtime_min < 100 THEN 'short' WHEN runtime_min < 140 THEN 'medium' ELSE 'long' END AS length,
             COUNT(*) AS n
      FROM movies
      GROUP BY length
      ORDER BY n DESC`)
    const total = result.rows.reduce((s, r) => s + (r[1] as number), 0)
    expect(total).toBe(db.getTable('movies')?.rows.length)
    const upper = db.query("SELECT UPPER(title) FROM movies WHERE title LIKE 'The %' LIMIT 3").rows
    expect(upper.every((r) => String(r[0]).startsWith('THE '))).toBe(true)
  })

  test('the plan before optimization contains a Filter that pushdown removes', () => {
    const plan = db.explain("SELECT title FROM movies WHERE genre = 'Drama' AND year BETWEEN 1990 AND 1999")
    expect(formatPlan(plan.logical)).toContain('Filter')
    expect(formatPlan(plan.optimized)).not.toContain('Filter')
  })
})
