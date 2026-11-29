// The transaction helper's signals and limits, against a real Postgres.

import { type AddressInfo, type Server, type Socket, createServer, connect as tcpConnect } from 'node:net'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { commitWasAttempted, createPool, queryWithin, tx } from '../../src/db.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { lockAtCommit, waitForBackend } from '../helpers/lost-connection.ts'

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

/**
 * Uncaught exceptions while `body` runs, and for `settleMs` after it: a lost
 * connection's `error` event arrives a moment after the query failed.
 */
async function uncaughtDuring(body: () => Promise<void>, settleMs = 300): Promise<unknown[]> {
  const caught: unknown[] = []
  const listener = (error: unknown) => caught.push(error)
  process.on('uncaughtException', listener)
  try {
    await body()
    await new Promise((resolve) => setTimeout(resolve, settleMs))
  } finally {
    process.off('uncaughtException', listener)
  }
  return caught
}

describe('tx: the connection is lost while the transaction holds it', () => {
  // A plain pg pool, not createPool: tx() itself must keep the process alive,
  // whoever made the pool. (The pool's own listener covers idle clients only.)
  function plainPool(): pg.Pool {
    const pool = new pg.Pool({ connectionString: db.url, max: 2 })
    pool.on('error', () => {})
    return pool
  }

  it('during COMMIT: the process goes on, the error is marked, and the pool works after it', async () => {
    const pool = plainPool()
    const gate = await lockAtCommit(db, 'tx_lost_commit')
    try {
      let error: unknown
      const uncaught = await uncaughtDuring(async () => {
        const running = tx(pool, async (client) => {
          await client.query('INSERT INTO tx_lost_commit (id) VALUES (1)')
        }).catch((caught: unknown) => caught)
        // COMMIT waits for the gate's lock. Now the server ends that session.
        const pid = await waitForBackend(db.pool, `query = 'COMMIT' AND wait_event = 'advisory'`)
        await db.pool.query('SELECT pg_terminate_backend($1)', [pid])
        error = await running
      })
      expect(uncaught).toEqual([])
      expect(error).toBeInstanceOf(Error)
      expect(commitWasAttempted(error)).toBe(true)
      // The broken client was dropped, not handed out again.
      expect((await pool.query<{ n: number }>('SELECT 1 AS n')).rows[0]?.n).toBe(1)
      // Postgres ended the session before the commit, so the row is not there.
      expect((await db.pool.query('SELECT 1 FROM tx_lost_commit')).rowCount).toBe(0)
    } finally {
      await gate.release()
      await pool.end()
    }
  })

  it('before COMMIT: the process goes on, and the error is not marked', async () => {
    const pool = plainPool()
    const holder = new pg.Client({ connectionString: db.url })
    await holder.connect()
    await holder.query('SELECT pg_advisory_lock(4243)')
    try {
      let error: unknown
      const uncaught = await uncaughtDuring(async () => {
        const running = tx(pool, async (client) => {
          await client.query('SELECT pg_advisory_xact_lock(4243)')
        }).catch((caught: unknown) => caught)
        const pid = await waitForBackend(db.pool, `query LIKE '%pg_advisory_xact_lock(4243)%' AND wait_event = 'advisory'`)
        await db.pool.query('SELECT pg_terminate_backend($1)', [pid])
        error = await running
      })
      expect(uncaught).toEqual([])
      expect(error).toBeInstanceOf(Error)
      expect(commitWasAttempted(error)).toBe(false)
      expect((await pool.query<{ n: number }>('SELECT 1 AS n')).rows[0]?.n).toBe(1)
    } finally {
      await holder.end()
      await pool.end()
    }
  })

  it("createPool's clients survive a lost connection while a library holds them", async () => {
    // As Kysely does for Better Auth: a client checked out with no listener of the caller's.
    const pool = createPool(db.url)
    try {
      const uncaught = await uncaughtDuring(async () => {
        const client = await pool.connect()
        const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid
        await db.pool.query('SELECT pg_terminate_backend($1)', [pid])
        await expect(client.query('SELECT pg_sleep(1)')).rejects.toThrow()
        // Still checked out when the socket closes, as in a library's transaction.
        await new Promise((resolve) => setTimeout(resolve, 300))
        client.release()
      })
      expect(uncaught).toEqual([])
      expect((await pool.query<{ n: number }>('SELECT 1 AS n')).rows[0]?.n).toBe(1)
    } finally {
      await pool.end()
    }
  })
})

/**
 * A TCP proxy to Postgres on 127.0.0.1 that can be frozen: it then keeps the
 * connections open but passes nothing on, like a network path that stopped.
 */
async function freezableProxy(target: URL): Promise<{ url: string; freeze: () => void; close: () => Promise<void> }> {
  const sockets: Socket[] = []
  let frozen = false
  const server: Server = createServer((inbound) => {
    const outbound = tcpConnect(Number(target.port), target.hostname)
    sockets.push(inbound, outbound)
    for (const [from, to] of [
      [inbound, outbound],
      [outbound, inbound],
    ] as const) {
      from.on('data', (chunk) => {
        if (!frozen) to.write(chunk)
      })
      from.on('error', () => to.destroy())
      from.on('close', () => to.destroy())
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = new URL(target)
  url.hostname = '127.0.0.1'
  url.port = String((server.address() as AddressInfo).port)
  return {
    url: url.toString(),
    freeze: () => {
      frozen = true
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('tx: the connection stays open and stops answering', () => {
  it('a statement: tx gives up soon after the statement timeout, the error is not marked, and the client is dropped', async () => {
    const proxy = await freezableProxy(new URL(db.url))
    const pool = createPool(proxy.url)
    try {
      const started = Date.now()
      const error = await tx(
        pool,
        async (client) => {
          proxy.freeze()
          await client.query('SELECT 1')
        },
        { statementTimeoutMs: 300 },
      ).catch((caught: unknown) => caught)
      // 300 ms + the 1 s margin, and no ROLLBACK that waits as long again.
      expect(Date.now() - started).toBeLessThan(2_500)
      expect(error).toBeInstanceOf(Error)
      expect(commitWasAttempted(error)).toBe(false)
      expect(pool.totalCount).toBe(0)
    } finally {
      await proxy.close()
      await pool.end()
    }
  })

  it('COMMIT: tx gives up soon after the statement timeout, and the error is marked', async () => {
    const proxy = await freezableProxy(new URL(db.url))
    const pool = createPool(proxy.url)
    try {
      const started = Date.now()
      const error = await tx(
        pool,
        async (client) => {
          await client.query('SELECT 1')
          // The next round trip is the COMMIT.
          proxy.freeze()
        },
        { statementTimeoutMs: 300 },
      ).catch((caught: unknown) => caught)
      expect(Date.now() - started).toBeLessThan(2_500)
      expect(error).toBeInstanceOf(Error)
      expect(commitWasAttempted(error)).toBe(true)
      expect(pool.totalCount).toBe(0)
    } finally {
      await proxy.close()
      await pool.end()
    }
  })
})
