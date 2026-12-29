import { describe, expect, test } from 'vitest'
import { csvToTable, parseCsvRecords } from '../csv'
import { Database } from '../database'
import { ERROR_MESSAGES, SqlError, type ErrorCode } from '../errors'
import { tokenize } from '../lexer'
import { fixtureDb } from './helpers'

const db = fixtureDb()

function errorFrom(run: () => unknown): SqlError {
  try {
    run()
  } catch (e) {
    if (e instanceof SqlError) return e
    throw e
  }
  throw new Error('expected an SqlError')
}

const query = (sql: string) => () => db.query(sql)

// A table whose declared type does not match its data, as a caller of addTable could build.
const mistyped = new Database()
mistyped.addTable({ name: 't', columns: [{ name: 'n', type: 'integer' }], rows: [['x']] })

// One trigger per error code, with the params the error must carry.
const cases: [ErrorCode, () => unknown, Record<string, string | number>][] = [
  ['unterminated_block_comment', () => tokenize('SELECT 1 /* x'), {}],
  ['invalid_number', () => tokenize('SELECT 1e'), { text: '1e' }],
  ['unterminated_string', () => tokenize("SELECT 'abc"), {}],
  ['unterminated_quoted_identifier', () => tokenize('SELECT "abc'), {}],
  ['empty_quoted_identifier', () => tokenize('SELECT ""'), {}],
  ['unexpected_character', () => tokenize('SELECT 1 # 2'), { char: '#' }],
  ['empty_query', query('  '), {}],
  ['unexpected_after_statement', query('SELECT 1; 2'), { foundType: 'token', found: '2' }],
  ['expected_alias', query('SELECT 1 AS 2'), { foundType: 'token', found: '2' }],
  ['expected_table_name', query('SELECT * FROM 1'), { foundType: 'token', found: '1' }],
  ['expected_nulls_order', query('SELECT * FROM people ORDER BY age NULLS x'), { foundType: 'token', found: 'x' }],
  ['expected_non_negative_integer', query('SELECT * FROM people LIMIT x'), { clause: 'LIMIT', foundType: 'token', found: 'x' }],
  ['expected_expression', query('SELECT FROM people'), { foundType: 'keyword', found: 'FROM' }],
  ['expected_column_name', query("SELECT people.'x' FROM people"), { qualifier: 'people', foundType: 'string', found: 'x' }],
  ['star_outside_count', query('SELECT SUM(*) FROM people'), { name: 'SUM' }],
  ['expected_when', query('SELECT CASE END'), { foundType: 'keyword', found: 'END' }],
  ['expected_keyword', query('SELECT CASE WHEN 1 2 END'), { expected: 'THEN', foundType: 'token', found: '2' }],
  ['expected_punctuation', query('SELECT LOWER(name FROM people'), { expected: ')', foundType: 'keyword', found: 'FROM' }],
  ['not_grouped', query('SELECT name, COUNT(*) FROM people'), { column: 'people.name', clause: 'SELECT' }],
  ['distinct_order_by', query('SELECT DISTINCT city FROM people ORDER BY age'), {}],
  ['unknown_table', query('SELECT * FROM peopel'), { name: 'peopel', suggestion: 'people' }],
  ['duplicate_table_name', query('SELECT * FROM people JOIN people ON 1 = 1'), { name: 'people' }],
  ['unknown_star_qualifier', query('SELECT x.* FROM people'), { name: 'x' }],
  ['star_without_from', query('SELECT *'), {}],
  ['order_by_position_out_of_range', query('SELECT name FROM people ORDER BY 3'), { position: 3, count: 1 }],
  ['group_by_position_out_of_range', query('SELECT name FROM people GROUP BY 3'), { position: 3, count: 1 }],
  ['group_by_aggregate', query('SELECT COUNT(*) FROM people GROUP BY 1'), {}],
  ['aggregate_not_allowed', query('SELECT * FROM people WHERE COUNT(*) > 1'), { name: 'COUNT', clause: 'WHERE' }],
  ['nested_aggregate', query('SELECT SUM(COUNT(*)) FROM people'), {}],
  ['aggregate_argument_count', query('SELECT SUM(age, score) FROM people'), { name: 'SUM', count: 2 }],
  ['aggregate_not_numeric', query('SELECT SUM(name) FROM people'), { name: 'SUM', expression: 'people.name', type: 'text' }],
  ['unknown_function', query('SELECT LOWR(name) FROM people'), { name: 'LOWR', suggestion: 'LOWER' }],
  ['distinct_outside_aggregate', query('SELECT LOWER(DISTINCT name) FROM people'), { name: 'LOWER' }],
  ['function_argument_count', query('SELECT SUBSTR(name) FROM people'), { name: 'SUBSTR', min: 2, max: 3, count: 1 }],
  ['unknown_qualifier', query('SELECT peple.name FROM people'), { name: 'peple', suggestion: 'people' }],
  ['unknown_table_column', query('SELECT people.nme FROM people'), { table: 'people', name: 'nme', suggestion: 'name' }],
  ['ambiguous_column', query('SELECT id FROM people a JOIN people b ON a.id = b.id'), { name: 'id', options: 'a.id, b.id' }],
  ['unknown_column_no_from', query('SELECT foo'), { name: 'foo' }],
  ['unknown_column', query('SELECT nme FROM people'), { name: 'nme', suggestion: 'name' }],
  ['negate_non_numeric', query("SELECT -'x'"), { value: 'x' }],
  ['operator_not_numeric', query("SELECT 'abc' * 2"), { operator: '*', value: 'abc' }],
  ['function_not_numeric', query("SELECT ABS('x')"), { name: 'ABS', value: 'x' }],
  ['function_not_integer', query("SELECT SUBSTR('x', 1.5)"), { name: 'SUBSTR', value: 1.5 }],
  ['substr_negative_length', query("SELECT SUBSTR('abc', 1, -1)"), {}],
  ['aggregate_value_not_numeric', () => mistyped.query('SELECT SUM(n) FROM t'), { name: 'SUM', value: 'x' }],
  ['subquery_column_count', query('SELECT (SELECT 1, 2)'), { count: 2 }],
  ['outer_aggregate', query('SELECT (SELECT SUM(p.age)) FROM people p'), { name: 'SUM' }],
  ['duplicate_cte', query('WITH a AS (SELECT 1), a AS (SELECT 2) SELECT 1'), { name: 'a' }],
  ['cte_column_count', query('WITH a (x, y) AS (SELECT 1) SELECT 1'), { name: 'a', expected: 2, count: 1 }],
  ['scalar_subquery_rows', query('SELECT (SELECT id FROM people)'), {}],
  ['csv_unterminated_quote', () => parseCsvRecords('a\n"open'), { line: 2 }],
  ['csv_unexpected_after_quote', () => parseCsvRecords('a\n"x"y'), { char: 'y', line: 2 }],
  ['csv_empty', () => csvToTable('t', ''), {}],
  ['csv_field_count', () => csvToTable('t', 'a,b\n1,2,3'), { record: 2, fields: 3, expected: 2 }],
]

describe('error codes', () => {
  test.each(cases)('%s', (code, run, params) => {
    const error = errorFrom(run)
    expect(error.code).toBe(code)
    expect(error.params).toEqual(params)
    // The English message is always derived from the same code and params.
    expect(error.message).toBe((ERROR_MESSAGES[code] as (p: typeof params) => string)(params))
  })

  test('every code has a trigger above', () => {
    expect(new Set(cases.map(([code]) => code))).toEqual(new Set(Object.keys(ERROR_MESSAGES)))
  })

  test('unknown table without a close match lists the available tables', () => {
    const error = errorFrom(query('SELECT * FROM nothing_like_it'))
    expect(error.params).toEqual({ name: 'nothing_like_it', available: 'people, orders' })
  })

  test('errors created directly have no code', () => {
    const error = new SqlError('csv', 'Bad file')
    expect(error.code).toBeUndefined()
    expect(error.params).toEqual({})
  })
})
