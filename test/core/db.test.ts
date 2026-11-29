// The transaction helper's signals and limits, against a real Postgres.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { commitWasAttempted, queryWithin, tx } from '../../src/db.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
})

afterAll(async () => {
  await db.drop()
})

describe('tx', () => {
  it('an error in the work is not marked: the transaction certainly did not commit', async () => {
    const error = await tx(db.pool, async () => {
      throw new Error('in the work')
    }).catch((caught: unknown) => caught)
    expect(commitWasAttempted(error)).toBe(false)
  })

  it('an error at COMMIT is marked: the transaction may have committed', async () => {
    // A deferred constraint fails at COMMIT, and Postgres rolls back. The
    // helper cannot tell that from a lost answer, so it marks both.
    await db.pool.query('CREATE TABLE IF NOT EXISTS commit_probe (id int PRIMARY KEY, parent int REFERENCES commit_probe (id) DEFERRABLE INITIALLY DEFERRED)')
    const error = await tx(db.pool, async (client) => {
      await client.query('INSERT INTO commit_probe (id, parent) VALUES (1, 99)')
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect(commitWasAttempted(error)).toBe(true)
    expect(commitWasAttempted(new Error('other'))).toBe(false)
    expect(commitWasAttempted('text')).toBe(false)
  })

  it('statementTimeoutMs: Postgres cancels a statement that takes longer, and only in that transaction', async () => {
    const started = Date.now()
    await expect(tx(db.pool, (client) => client.query('SELECT pg_sleep(5)'), { statementTimeoutMs: 200 })).rejects.toThrow(/statement timeout/)
    expect(Date.now() - started).toBeLessThan(2_000)
    // SET LOCAL ended with the transaction: the next one on the pool has no limit.
    const setting = await tx(db.pool, (client) => client.query<{ s: string }>(`SELECT current_setting('statement_timeout') AS s`))
    expect(setting.rows[0]?.s).toBe('0')
    await expect(tx(db.pool, async () => {}, { statementTimeoutMs: 1.5 })).rejects.toThrow()
  })
})

describe('queryWithin', () => {
  it('gives up after the limit, and the pool goes on working', async () => {
    const started = Date.now()
    await expect(queryWithin(db.pool, 200, 'SELECT pg_sleep(3)', [])).rejects.toThrow(/timeout/)
    expect(Date.now() - started).toBeLessThan(2_000)
    const result = await queryWithin<{ n: number }>(db.pool, 1_000, 'SELECT $1::int AS n', [7])
    expect(result.rows[0]?.n).toBe(7)
  })
})
