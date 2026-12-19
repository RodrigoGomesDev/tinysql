import { describe, expect, test } from 'vitest'
import { Database } from '../../core'
import { EXAMPLES, SAMPLE_FILES } from '../samples'

describe('sample queries', () => {
  const db = new Database()
  for (const { fileName, text } of SAMPLE_FILES) db.loadCsv(fileName, text)

  test.each(EXAMPLES.map((e) => [e.title, e.sql] as const))('%s runs on the sample data', (_title, sql) => {
    expect(db.query(sql).rows.length).toBeGreaterThan(0)
  })
})
