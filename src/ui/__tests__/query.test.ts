import { describe, expect, test } from 'vitest'
import { Database } from '../../core'
import { errorSpanFor, previewQuery } from '../query'

describe('previewQuery', () => {
  test.each(['order', 'select', 'group', 'case', 'a "b"', '2024 data', 'população', 'movies'])('runs for a table called %s', (name) => {
    const db = new Database()
    db.addTable({ name, columns: [{ name: 'x', type: 'integer' }], rows: [[1]] })
    expect(db.query(previewQuery(name)).rows).toEqual([[1]])
  })
})

describe('errorSpanFor', () => {
  const error = { sql: 'SELECT titel', span: { start: 7, end: 12 } }

  test('underlines the query that failed', () => {
    expect(errorSpanFor(error, 'SELECT titel')).toEqual(error.span)
  })

  test('drops the underline once the query is edited', () => {
    expect(errorSpanFor(error, 'SELECT title, year')).toBeUndefined()
  })
})
