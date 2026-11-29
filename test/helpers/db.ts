// A fresh Postgres database for one test file.
//
// The tests use a real Postgres: start it with scripts/test-db.sh, or point
// TEST_DATABASE_URL at one (CI does). Each call makes its own database, runs
// the migrations in it, and drops it at the end.

import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { type Pool, createPool } from '../../src/db.ts'
import { migrate } from '../../src/migrate.ts'

const adminUrl = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres'

export interface TestDatabase {
  pool: Pool
  url: string
  /** Closes the pool and drops the database. Call it in afterAll. */
  drop(): Promise<void>
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `tp_test_${randomBytes(6).toString('hex')}`
  const admin = new pg.Client({ connectionString: adminUrl })
  try {
    await admin.connect()
  } catch {
    throw new Error('The tests need Postgres. Start it with scripts/test-db.sh, or set TEST_DATABASE_URL.')
  }
  await admin.query(`CREATE DATABASE ${name}`)
  await admin.end()

  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  const pool = createPool(url.toString())
  await migrate(pool)

  return {
    pool,
    url: url.toString(),
    async drop() {
      await pool.end()
      const client = new pg.Client({ connectionString: adminUrl })
      await client.connect()
      await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
      await client.end()
    },
  }
}
