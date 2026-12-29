import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { Database } from '../../core'
import { ResultsTable } from '../components/ResultsTable'

describe('ResultsTable', () => {
  test('shows an EXPLAIN plan as preformatted, indented text', () => {
    const db = new Database()
    db.loadCsv('t.csv', 'x\n1')
    const html = renderToStaticMarkup(createElement(ResultsTable, { result: db.query('EXPLAIN SELECT x FROM t WHERE x > 0') }))
    expect(html).toContain('<pre')
    expect(html).toContain('\n  Scan t')
  })
})
