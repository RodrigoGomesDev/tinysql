import { describe, expect, test } from 'vitest'
import { fixtureDb } from './helpers'

const text = (rows: unknown[][]) => rows.map((r) => String(r[0])).join('\n')

describe('EXPLAIN in SQL', () => {
  const db = fixtureDb()

  test('EXPLAIN returns the optimized plan as text without running the query', () => {
    const result = db.query("EXPLAIN SELECT name FROM people WHERE city = 'Lisbon'")
    expect(result.columns).toEqual([{ name: 'plan', type: 'text' }])
    const plan = text(result.rows)
    expect(plan).toContain('Scan people')
    expect(plan).not.toContain('rows=')
    expect(plan).not.toContain('Execution time')
  })

  test('EXPLAIN ANALYZE runs the query and reports rows per operator', () => {
    const result = db.query("EXPLAIN ANALYZE SELECT name FROM people WHERE city = 'Lisbon'")
    const plan = text(result.rows)
    expect(plan).toMatch(/Project people\.name {2}\(rows=2\)/)
    expect(plan).toMatch(/Scan people {2}\(rows=2\)/)
    expect(plan).toContain('Rows returned: 2')
    expect(plan).toMatch(/Execution time: \d+\.\d{3} ms/)
    expect(result.plan.optimized.rows).toBe(2)
  })

  test('EXPLAIN ANALYZE shows that LIMIT stops the scan early', () => {
    const plan = text(db.query('EXPLAIN ANALYZE SELECT name FROM people LIMIT 1').rows)
    expect(plan).toMatch(/Limit .*\(rows=1\)/)
    expect(plan).toMatch(/Scan people .*\(rows=1\)/)
    expect(plan).toContain('Rows returned: 1')
  })

  test('EXPLAIN ANALYZE lists the optimizer rewrites that fired', () => {
    const plan = text(db.query('EXPLAIN ANALYZE SELECT name FROM people WHERE age > 10 * 3').rows)
    expect(plan).toContain('Optimizations:')
  })

  test('EXPLAIN ANALYZE reports runtime errors like the plain query does', () => {
    expect(() => db.query('EXPLAIN ANALYZE SELECT -name FROM people')).toThrow(
      expect.objectContaining({ kind: 'runtime', code: 'negate_non_numeric' }),
    )
    // Plain EXPLAIN never executes, so the same query only returns its plan.
    expect(() => db.query('EXPLAIN SELECT -name FROM people')).not.toThrow()
  })
})
