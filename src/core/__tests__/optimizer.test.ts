import { describe, expect, test } from 'vitest'
import type { ExplainNode } from '../explain'
import { formatPlan } from '../explain'
import { fixtureDb, rows } from './helpers'

const db = fixtureDb()

function find(node: ExplainNode, operator: string): ExplainNode[] {
  return [...(node.operator === operator ? [node] : []), ...node.children.flatMap((c) => find(c, operator))]
}
const detail = (node: ExplainNode | undefined, label: string) => node?.details.find((d) => d.label === label)?.value

describe('constant folding', () => {
  test('folds arithmetic on literals before execution', () => {
    const { optimized, optimizations } = db.explain('SELECT name FROM people WHERE age > 10 * 3 + 1')
    expect(detail(find(optimized, 'Scan')[0], 'filter')).toBe('people.age > 31')
    expect(optimizations[0]).toMatch(/Folded constants/)
  })

  test('removes always-true predicates and simplifies boolean identities', () => {
    const { optimized, optimizations } = db.explain('SELECT name FROM people WHERE 1 = 1 AND (age > 30 OR FALSE)')
    expect(detail(find(optimized, 'Scan')[0], 'filter')).toBe('people.age > 30')
    const always = db.explain('SELECT name FROM people WHERE 2 > 1')
    expect(find(always.optimized, 'Filter')).toHaveLength(0)
    expect(detail(find(always.optimized, 'Scan')[0], 'filter')).toBeUndefined()
    expect(always.optimizations).toContain('Removed an always-true filter')
    expect(optimizations.length).toBeGreaterThan(0)
  })

  test('leaves failing constant expressions for the executor to report', () => {
    expect(() => db.query("SELECT 'x' * 2")).toThrowError(/expects numbers/)
  })
})

describe('predicate pushdown', () => {
  test('moves WHERE conjuncts into the scan of the table they reference', () => {
    const { optimized, logical } = db.explain(
      "SELECT p.name, o.amount FROM people p JOIN orders o ON o.person_id = p.id WHERE p.city = 'Lisbon' AND o.amount > 15",
    )
    expect(find(logical, 'Filter')).toHaveLength(1)
    expect(find(optimized, 'Filter')).toHaveLength(0)
    const scans = find(optimized, 'Scan')
    expect(detail(scans[0], 'filter')).toBe("p.city = 'Lisbon'")
    expect(detail(scans[1], 'filter')).toBe('o.amount > 15')
  })

  test('turns a comma join plus an equality in WHERE into a hash join', () => {
    const { optimized, optimizations } = db.explain('SELECT p.name FROM people p, orders o WHERE p.id = o.person_id')
    expect(find(optimized, 'HashJoin')).toHaveLength(1)
    expect(optimizations).toContain('Turned a cross join with an equality predicate into a hash join')
    expect(rows(db, 'SELECT COUNT(*) FROM people p, orders o WHERE p.id = o.person_id')).toEqual([[4]])
  })

  test('does not push right-side WHERE predicates below a LEFT JOIN', () => {
    const { optimized } = db.explain('SELECT p.id FROM people p LEFT JOIN orders o ON o.person_id = p.id WHERE o.amount IS NULL')
    expect(find(optimized, 'Filter').map((f) => f.title)).toEqual(['o.amount IS NULL'])
    expect(rows(db, 'SELECT p.id FROM people p LEFT JOIN orders o ON o.person_id = p.id WHERE o.amount IS NULL ORDER BY 1')).toEqual([
      [2], [4], [5],
    ])
  })

  test('pushes right-only ON conditions of a LEFT JOIN into the right scan', () => {
    const { optimized } = db.explain('SELECT p.id FROM people p LEFT JOIN orders o ON o.person_id = p.id AND o.amount > 15')
    expect(detail(find(optimized, 'Scan')[1], 'filter')).toBe('o.amount > 15')
    expect(detail(find(optimized, 'HashJoin')[0], 'condition')).toBeUndefined()
  })

  test('keeps HAVING above the aggregate', () => {
    const { optimized } = db.explain('SELECT city FROM people GROUP BY city HAVING COUNT(*) > 1')
    expect(optimized.children[0]?.operator).toBe('Filter')
    expect(optimized.children[0]?.children[0]?.operator).toBe('Aggregate')
  })
})

describe('projection pruning', () => {
  test('scans only the columns the query needs; pushed filters read the stored row directly', () => {
    const { optimized, optimizations } = db.explain("SELECT name FROM people WHERE city = 'Porto'")
    expect(detail(find(optimized, 'Scan')[0], 'columns')).toBe('name (1 of 6)')
    expect(optimizations).toContain('Pruned 5 unused columns from people')
    const unpushed = db.explain("SELECT name FROM people WHERE city = 'Porto'", { optimizer: { predicatePushdown: false } })
    expect(detail(find(unpushed.optimized, 'Scan')[0], 'columns')).toBe('name, city (2 of 6)')
  })

  test('COUNT(*) reads no columns at all', () => {
    const { optimized } = db.explain('SELECT COUNT(*) FROM people')
    expect(detail(find(optimized, 'Scan')[0], 'columns')).toBe('none')
    expect(rows(db, 'SELECT COUNT(*) FROM people')).toEqual([[5]])
  })

  test('keeps join keys and sort keys even when they are not selected', () => {
    const result = db.query('SELECT o.order_id FROM people p JOIN orders o ON o.person_id = p.id ORDER BY p.name, o.order_id')
    expect(result.rows.map((r) => r[0])).toEqual([100, 101, 104, 102])
    expect(detail(find(result.plan.optimized, 'Scan')[0], 'columns')).toBe('id, name (2 of 6)')
  })
})

describe('optimizer correctness', () => {
  const queries = [
    "SELECT p.name, o.amount FROM people p JOIN orders o ON o.person_id = p.id WHERE p.city = 'Lisbon' AND o.amount > 1 + 1 ORDER BY 2",
    'SELECT p.id, o.order_id FROM people p LEFT JOIN orders o ON o.person_id = p.id AND o.amount > 15 WHERE p.age > 20 ORDER BY 1, 2',
    'SELECT city, COUNT(*), AVG(score) FROM people WHERE TRUE AND active GROUP BY city HAVING COUNT(*) >= 1 ORDER BY city',
    'SELECT DISTINCT p.city FROM people p, orders o WHERE p.id = o.person_id AND o.amount IS NOT NULL ORDER BY 1',
  ]
  test.each(queries)('optimized and unoptimized plans agree: %s', (sql) => {
    const off = { optimizer: { constantFolding: false, predicatePushdown: false, projectionPruning: false } }
    expect(db.query(sql).rows).toEqual(db.query(sql, off).rows)
  })

  test('the unoptimized plan is reported as-is when rules are disabled', () => {
    const off = { optimizer: { constantFolding: false, predicatePushdown: false, projectionPruning: false } }
    const result = db.query('SELECT name FROM people WHERE age > 1 + 1', off)
    expect(result.plan.optimizations).toEqual([])
    expect(formatPlan(result.plan.optimized)).toContain('Filter people.age > 1 + 1')
  })

  test('annotates each operator with the rows it produced and stops early under LIMIT', () => {
    const { optimized } = db.query('SELECT name FROM people LIMIT 2').plan
    expect(optimized.rows).toBe(2)
    expect(find(optimized, 'Scan')[0]?.rows).toBe(2)
  })
})
