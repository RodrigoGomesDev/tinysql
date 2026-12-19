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
})
