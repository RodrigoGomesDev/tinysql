import { describe, expect, test } from 'vitest'
import { csvToTable, tableNameFromFile } from '../csv'
import { Database } from '../database'
import { displayValue } from '../values'
import { fixtureDb, rows } from './helpers'

function db(): Database {
  const database = fixtureDb()
  database.loadCsv('codes.csv', 'id,code,qty\n1,7,1\n2,07,1\n3,7.0,\n4,a,2')
  return database
}

const unoptimized = { optimizer: { constantFolding: false, predicatePushdown: false, projectionPruning: false } }

describe('BETWEEN with a NULL bound', () => {
  test('is decided by the other bound when that is enough', () => {
    expect(rows(db(), 'SELECT 10 BETWEEN NULL AND 5, 10 NOT BETWEEN NULL AND 5, 1 NOT BETWEEN 2 AND NULL')).toEqual([[false, true, true]])
    expect(rows(db(), 'SELECT 3 BETWEEN NULL AND 5, 3 NOT BETWEEN 2 AND NULL, NULL BETWEEN 1 AND 2')).toEqual([[null, null, null]])
  })
})

describe('text join keys', () => {
  test.each([
    'SELECT a.id, b.id FROM codes a JOIN codes b ON a.code = b.code ORDER BY a.id, b.id',
    'SELECT a.id, b.id FROM codes a, codes b WHERE a.code = b.code ORDER BY a.id, b.id',
  ])('compare as text, like the = operator: %s', (sql) => {
    const expected = [[1, 1], [2, 2], [3, 3], [4, 4]]
    expect(db().query(sql).rows).toEqual(expected)
    expect(db().query(sql, unoptimized).rows).toEqual(expected)
  })

  test('still match numbers against numeric text', () => {
    expect(rows(db(), 'SELECT c.id, p.id FROM codes c JOIN people p ON c.code = p.id + 6')).toEqual([[1, 1], [2, 1], [3, 1]])
  })
})

describe('DISTINCT aggregates', () => {
  test('keep different text values that read as the same number', () => {
    expect(rows(db(), 'SELECT COUNT(DISTINCT code) FROM codes')).toEqual([[4]])
  })
})

describe('NULLIF', () => {
  test('uses the same equality as =', () => {
    expect(rows(db(), "SELECT NULLIF(7, '7.0'), NULLIF('07', '7'), NULLIF(1, TRUE)")).toEqual([[null, '07', null]])
  })
})

describe('boolean identities', () => {
  test.each([
    'SELECT age AND 1 = 1 FROM people WHERE id = 1',
    'SELECT age OR 1 = 0 FROM people WHERE id = 1',
  ])('do not turn a non-boolean operand into the result: %s', (sql) => {
    expect(db().query(sql).rows).toEqual([[true]])
    expect(db().query(sql, unoptimized).rows).toEqual([[true]])
  })
})

describe('ORDER BY an output column name', () => {
  test('resolves to the selected column even when both joined tables have it', () => {
    expect(rows(db(), 'SELECT p.id FROM people p JOIN codes c ON c.id = p.id ORDER BY id DESC')).toEqual([[4], [3], [2], [1]])
  })
})

describe('non-ASCII names', () => {
  test('are valid identifiers without quotes', () => {
    const database = new Database()
    database.loadCsv('população.csv', 'país,população\nBrasil,216')
    expect(rows(database, 'SELECT país, população FROM população')).toEqual([['Brasil', 216]])
    expect(tableNameFromFile('Orçamento São Paulo.csv')).toBe('orçamento_são_paulo')
  })
})

describe('CSV types', () => {
  test('keep codes with leading zeros as text', () => {
    const table = csvToTable('t', 'zip\n01310\n00004')
    expect(table.columns[0]?.type).toBe('text')
    expect(table.rows).toEqual([['01310'], ['00004']])
    expect(csvToTable('t', 'x\n0\n0.5\n-0.25').columns[0]?.type).toBe('float')
  })

  test('keep integers beyond double precision as text', () => {
    const table = csvToTable('t', 'key\n12345678901234567891')
    expect(table.rows).toEqual([['12345678901234567891']])
  })

  test('never produce two columns with the same name', () => {
    const names = csvToTable('t', 'a,a,a_2\n1,2,3').columns.map((c) => c.name)
    expect(new Set(names).size).toBe(3)
  })
})

describe('number formatting', () => {
  test('keeps very small and very large floats', () => {
    expect(displayValue(1e-12)).toBe('1e-12')
    expect(displayValue(1.5e300)).toBe('1.5e+300')
    expect(displayValue(0.1 + 0.2)).toBe('0.3')
    expect(displayValue(1234567.891)).toBe('1234567.891')
  })

  test('ROUND to more digits than a double holds returns the value', () => {
    expect(rows(db(), 'SELECT ROUND(2.5, 400)')).toEqual([[2.5]])
  })
})

describe('result types', () => {
  test('widen mixed integer and float branches to float', () => {
    const result = db().query('SELECT CASE WHEN id = 1 THEN 1 ELSE 2.5 END AS c, COALESCE(age, score) AS d FROM people')
    expect(result.columns.map((c) => c.type)).toEqual(['float', 'float'])
  })
})

describe('sums of floats', () => {
  test('do not accumulate rounding error', () => {
    const database = new Database()
    database.loadCsv('f.csv', `g,x\n${Array(10).fill('a,0.1').join('\n')}\nb,1e16\nb,1.5\nb,-1e16`)
    expect(rows(database, 'SELECT g, SUM(x), AVG(x) FROM f GROUP BY g')).toEqual([['a', 1, 0.1], ['b', 1.5, 0.5]])
  })
})

describe('HAVING', () => {
  test('can refer to a select alias, as GROUP BY and ORDER BY can', () => {
    expect(rows(db(), 'SELECT city, COUNT(*) AS n FROM people GROUP BY city HAVING n > 1 ORDER BY city')).toEqual([['Lisbon', 2], ['Porto', 2]])
  })
})
