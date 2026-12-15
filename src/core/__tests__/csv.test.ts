import { describe, expect, test } from 'vitest'
import { csvToTable, inferColumnType, parseCsvRecords, tableNameFromFile } from '../csv'
import { Database } from '../database'

describe('CSV records', () => {
  test('splits simple records', () => {
    expect(parseCsvRecords('a,b\n1,2\n')).toEqual([['a', 'b'], ['1', '2']])
  })

  test('handles quoted delimiters, escaped quotes and embedded newlines', () => {
    expect(parseCsvRecords('name,note\n"Smith, J","He said ""hi""\nthen left"\n')).toEqual([
      ['name', 'note'],
      ['Smith, J', 'He said "hi"\nthen left'],
    ])
  })

  test('accepts CRLF line endings, a BOM and no trailing newline', () => {
    expect(parseCsvRecords('﻿a,b\r\n1,2')).toEqual([['a', 'b'], ['1', '2']])
  })

  test('maps unquoted empty fields to null but keeps quoted empty strings', () => {
    expect(parseCsvRecords('a,b,c\n,"",x')).toEqual([['a', 'b', 'c'], [null, '', 'x']])
  })

  test('skips blank lines', () => {
    expect(parseCsvRecords('a\n\n1\n\n')).toEqual([['a'], ['1']])
  })

  test('supports a custom delimiter', () => {
    expect(parseCsvRecords('a;b\n1;2', { delimiter: ';' })).toEqual([['a', 'b'], ['1', '2']])
  })

  test('reports unterminated quotes and garbage after a closing quote', () => {
    expect(() => parseCsvRecords('a\n"open')).toThrowError(/Unterminated quoted field starting on line 2/)
    expect(() => parseCsvRecords('a\n"x"y')).toThrowError(/Unexpected character 'y' after closing quote on line 2/)
  })
})

describe('type inference', () => {
  test.each([
    [['1', '-2', null], 'integer'],
    [['1', '2.5', '3e2'], 'float'],
    [['true', 'FALSE'], 'boolean'],
    [['2024-01-02', '1999-12-31'], 'date'],
    [['2024-01-02T10:00:00Z'], 'date'],
    [['2024-13-45x'], 'text'],
    [['1', 'one'], 'text'],
    [[null, null], 'text'],
  ] as const)('%j -> %s', (values, expected) => {
    expect(inferColumnType([...values])).toBe(expected)
  })

  test('converts cells to typed values with NULL for empty fields', () => {
    const table = csvToTable('t', 'i,f,b,d,s\n1,1.5,true,2024-01-01,x\n,,,,\n')
    expect(table.columns.map((c) => c.type)).toEqual(['integer', 'float', 'boolean', 'date', 'text'])
    expect(table.rows).toEqual([
      [1, 1.5, true, '2024-01-01', 'x'],
      [null, null, null, null, null],
    ])
  })
})

describe('tables from CSV', () => {
  test('derives safe table names from file names', () => {
    expect(tableNameFromFile('movies.csv')).toBe('movies')
    expect(tableNameFromFile('My Data (2024).CSV')).toBe('my_data_2024')
    expect(tableNameFromFile('2024-sales.csv')).toBe('t_2024_sales')
    expect(tableNameFromFile('.csv')).toBe('table')
  })

  test('deduplicates and fills in header names', () => {
    const table = csvToTable('t', 'id,,ID,name\n1,2,3,x')
    expect(table.columns.map((c) => c.name)).toEqual(['id', 'column_2', 'ID_2', 'name'])
  })

  test('pads short records with NULL and rejects long ones', () => {
    expect(csvToTable('t', 'a,b,c\n1').rows).toEqual([[1, null, null]])
    expect(() => csvToTable('t', 'a,b\n1,2,3')).toThrowError(/Record 2 has 3 fields but the header has 2/)
  })

  test('rejects an empty file', () => {
    expect(() => csvToTable('t', '')).toThrowError(/header row is required/)
  })

  test('loaded CSVs are queryable by file name and can be replaced or dropped', () => {
    const db = new Database()
    db.loadCsv('Scores.csv', 'v\n1\n2')
    expect(db.query('SELECT SUM(v) FROM scores').rows).toEqual([[3]])
    db.loadCsv('scores.csv', 'v\n10')
    expect(db.query('SELECT SUM(v) FROM SCORES').rows).toEqual([[10]])
    expect(db.dropTable('scores')).toBe(true)
    expect(db.tableNames()).toEqual([])
  })
})
