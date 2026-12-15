import { describe, expect, test } from 'vitest'
import { SqlError } from '../errors'
import { fixtureDb } from './helpers'

const db = fixtureDb()

function errorOf(sql: string): SqlError {
  try {
    db.query(sql)
  } catch (e) {
    if (e instanceof SqlError) return e
    throw e
  }
  throw new Error(`expected an error for: ${sql}`)
}

describe('semantic errors', () => {
  test.each([
    ['SELECT * FROM peopel', /Unknown table 'peopel'. Did you mean 'people'\?/],
    ['SELECT * FROM nothing_like_it', /Unknown table 'nothing_like_it'. Available tables: people, orders/],
    ['SELECT nmae FROM people', /Unknown column 'nmae'. Did you mean 'name'\?/],
    ['SELECT x.name FROM people p', /Unknown table or alias 'x'/],
    ['SELECT p.salary FROM people p', /Table 'p' has no column 'salary'/],
    ['SELECT name', /Unknown column 'name' \(the query has no FROM clause\)/],
    ['SELECT * FROM people a JOIN people a ON a.id = a.id', /Table name 'a' is used more than once/],
    ['SELECT id FROM people p JOIN orders o ON o.person_id = p.id JOIN people q ON q.id = p.id', /Column 'id' is ambiguous; qualify it as one of: p.id, q.id/],
    ['SELECT * FROM people WHERE COUNT(*) > 1', /Aggregate function COUNT\(\) is not allowed in WHERE/],
    ['SELECT SUM(MAX(age)) FROM people', /Aggregate function calls cannot be nested/],
    ['SELECT city, name FROM people GROUP BY city', /Column 'people.name' must appear in the GROUP BY clause/],
    ['SELECT name, COUNT(*) FROM people', /Column 'people.name' must appear in the GROUP BY clause/],
    ['SELECT city FROM people GROUP BY city ORDER BY age', /must appear in the GROUP BY clause or be used in an aggregate function \(in ORDER BY\)/],
    ['SELECT SUM(name) FROM people', /SUM\(\) expects a numeric argument but 'people.name' is text/],
    ['SELECT LOWR(name) FROM people', /Unknown function LOWR\(\). Did you mean 'LOWER'\?/],
    ['SELECT ROUND() FROM people', /ROUND\(\) takes 1 to 2 arguments but got 0/],
    ['SELECT LOWER(name, 1) FROM people', /LOWER\(\) takes 1 argument but got 2/],
    ['SELECT COALESCE() FROM people', /COALESCE\(\) takes at least 1 argument but got 0/],
    ['SELECT COUNT(a, b) FROM people', /COUNT\(\) takes exactly 1 argument but got 2/],
    ['SELECT UPPER(DISTINCT name) FROM people', /DISTINCT is only allowed inside aggregate functions/],
    ['SELECT name FROM people ORDER BY 3', /ORDER BY position 3 is not in the select list \(1..1\)/],
    ['SELECT COUNT(*) FROM people GROUP BY 1', /Cannot GROUP BY an aggregate expression/],
    ['SELECT DISTINCT city FROM people ORDER BY age', /With SELECT DISTINCT, ORDER BY expressions must appear in the select list/],
    ['SELECT nope.* FROM people', /Unknown table or alias 'nope'/],
    ['SELECT *', /'SELECT \*' requires a FROM clause/],
  ])('%s', (sql, message) => {
    expect(errorOf(sql).message).toMatch(message)
  })

  test('semantic errors carry the position of the offending identifier', () => {
    const e = errorOf('SELECT id,\n       nmae\nFROM people')
    expect(e.kind).toBe('semantic')
    expect([e.line, e.column]).toEqual([2, 8])
    expect(e.format()).toBe("Error at line 2, column 8: Unknown column 'nmae'. Did you mean 'name'?\n2 |        nmae\n           ^^^^")
  })

  test('runtime errors point at the failing expression', () => {
    const e = errorOf('SELECT name || 1, age * city FROM people')
    expect(e.kind).toBe('runtime')
    expect(e.column).toBe(19)
    expect(e.message).toMatch(/Operator '\*' expects numbers but got 'Lisbon'/)
  })

  test('errors without a known position still format cleanly', () => {
    expect(new SqlError('csv', 'Bad file').format()).toBe('CSV error: Bad file')
  })
})
