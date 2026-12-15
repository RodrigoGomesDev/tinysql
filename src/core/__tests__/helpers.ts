import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Database } from '../database'
import type { Row } from '../types'

const dataDir = join(import.meta.dirname, '..', '..', 'data')

export function sampleDb(): Database {
  const db = new Database()
  for (const file of ['movies.csv', 'ratings.csv', 'countries.csv']) {
    db.loadCsv(file, readFileSync(join(dataDir, file), 'utf8'))
  }
  return db
}

/** Small hand-written fixture whose expected answers are easy to verify by eye. */
export function fixtureDb(): Database {
  const db = new Database()
  db.loadCsv(
    'people.csv',
    [
      'id,name,age,city,score,active',
      '1,Ana,31,Lisbon,8.5,true',
      '2,Bruno,25,Porto,7,false',
      '3,Carla,42,Lisbon,9.25,true',
      '4,Davi,,Porto,,true',
      '5,Eva,25,Braga,6.5,false',
    ].join('\n'),
  )
  db.loadCsv(
    'orders.csv',
    [
      'order_id,person_id,amount,placed_on',
      '100,1,20.5,2024-01-03',
      '101,1,10,2024-02-11',
      '102,3,99.9,2024-02-15',
      '103,9,5,2024-03-01',
      '104,2,,2024-03-09',
    ].join('\n'),
  )
  return db
}

export function rows(db: Database, sql: string): Row[] {
  return db.query(sql).rows
}
