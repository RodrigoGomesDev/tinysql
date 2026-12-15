import { describe, expect, test } from 'vitest'
import { Database } from '../database'
import type { Value } from '../types'

const db = new Database()
const value = (expr: string): Value => db.query(`SELECT ${expr}`).rows[0]?.[0] ?? null

describe('scalar expressions', () => {
  test.each([
    ['1 + 2 * 3', 7],
    ['(1 + 2) * 3', 9],
    ['7 / 2', 3.5],
    ['7 % 3', 1],
    ['-(2 - 5)', 3],
    ['1 / 0', null],
    ["'2' + 3", 5],
    ["'a' || 'b' || 1", 'ab1'],
    ['NULL + 1', null],
    ["NULL || 'x'", null],
  ])('arithmetic %s = %j', (expr, expected) => {
    expect(value(expr)).toBe(expected)
  })

  test.each([
    ['1 < 2', true],
    ["'abc' < 'abd'", true],
    ["'2024-01-01' < '2024-02-01'", true],
    ['2 <> 2', false],
    ['3 >= 3', true],
    ["'10' = 10", true],
    ['NULL = NULL', null],
    ['TRUE = TRUE', true],
  ])('comparison %s = %j', (expr, expected) => {
    expect(value(expr)).toBe(expected)
  })

  test.each([
    ['TRUE AND NULL', null],
    ['FALSE AND NULL', false],
    ['TRUE OR NULL', true],
    ['FALSE OR NULL', null],
    ['NOT NULL', null],
    ['NOT FALSE', true],
  ])('three-valued logic %s = %j', (expr, expected) => {
    expect(value(expr)).toBe(expected)
  })

  test.each([
    ["'Hello' LIKE 'H%'", true],
    ["'Hello' LIKE 'h%'", false],
    ["'Hello' ILIKE 'h%'", true],
    ["'Hello' LIKE 'H_llo'", true],
    ["'Hello' NOT LIKE '%z%'", true],
    ["'a.b' LIKE 'a.b'", true],
    ["'axb' LIKE 'a.b'", false],
    ["'100%' LIKE '100\\%'", true],
    ['NULL LIKE \'%\'', null],
  ])('LIKE %s = %j', (expr, expected) => {
    expect(value(expr)).toBe(expected)
  })

  test.each([
    ['2 IN (1, 2, 3)', true],
    ['5 IN (1, 2)', false],
    ['5 NOT IN (1, 2)', true],
    ['5 IN (1, NULL)', null],
    ['NULL IN (1)', null],
    ['3 BETWEEN 1 AND 3', true],
    ['0 BETWEEN 1 AND 3', false],
    ['0 NOT BETWEEN 1 AND 3', true],
    ["'b' BETWEEN 'a' AND 'c'", true],
    ['NULL IS NULL', true],
    ['1 IS NOT NULL', true],
  ])('predicate %s = %j', (expr, expected) => {
    expect(value(expr)).toBe(expected)
  })

  test.each([
    ["CASE WHEN 1 > 2 THEN 'a' WHEN 2 > 1 THEN 'b' ELSE 'c' END", 'b'],
    ["CASE WHEN FALSE THEN 'a' END", null],
    ["CASE 3 WHEN 1 THEN 'one' WHEN 3 THEN 'three' END", 'three'],
    ["CASE NULL WHEN NULL THEN 'match' ELSE 'no' END", 'no'],
  ])('CASE %s = %j', (expr, expected) => {
    expect(value(expr)).toBe(expected)
  })

  test.each([
    ["LOWER('AbC')", 'abc'],
    ["UPPER('AbC')", 'ABC'],
    ["LENGTH('héllo')", 5],
    ["TRIM('  x  ')", 'x'],
    ['ABS(-4)', 4],
    ['ROUND(2.5)', 3],
    ['ROUND(-2.5)', -3],
    ['ROUND(3.14159, 2)', 3.14],
    ['ROUND(1.005, 2)', 1.01],
    ["SUBSTR('database', 1, 4)", 'data'],
    ["SUBSTR('database', 5)", 'base'],
    ["SUBSTR('database', 0, 3)", 'da'],
    ['COALESCE(NULL, NULL, 3, 4)', 3],
    ['COALESCE(NULL)', null],
    ['NULLIF(1, 1)', null],
    ['NULLIF(1, 2)', 1],
    ['UPPER(NULL)', null],
  ])('function %s = %j', (expr, expected) => {
    expect(value(expr)).toBe(expected)
  })

  test('reports runtime type errors with the offending expression position', () => {
    expect(() => db.query("SELECT 'abc' * 2")).toThrowError(/Operator '\*' expects numbers but got 'abc'/)
    expect(() => db.query("SELECT ABS('x')")).toThrowError(/ABS\(\) expects a number but got 'x'/)
    expect(() => db.query("SELECT SUBSTR('x', 1.5)")).toThrowError(/SUBSTR\(\) expects an integer/)
    expect(() => db.query("SELECT -'x'")).toThrowError(/Cannot negate non-numeric value 'x'/)
  })
})
