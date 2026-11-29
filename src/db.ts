// The Postgres pool and a transaction helper.
//
// On Neon the pooled URL is PgBouncer in transaction mode: one transaction
// stays on one connection, but two statements outside a transaction may not.
// So anything that must hold a lock or see its own writes goes through tx().

import pg from 'pg'

export type Pool = pg.Pool
export type Client = pg.PoolClient
/** Anything that runs a query: the pool, or a client inside a transaction. */
export type Queryable = Pick<pg.Pool, 'query'>

export function createPool(databaseUrl: string): Pool {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 5,
    // A serverless instance can be frozen at any time; idle connections go quickly.
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 10_000,
  })
  // An idle connection that the server closed must not crash the process.
  pool.on('error', () => {})
  return pool
}

const TRANSACTION_START = `BEGIN; SET LOCAL idle_in_transaction_session_timeout = '15s'; SET LOCAL lock_timeout = '15s'`

/**
 * Runs `work` in one transaction on one connection. Commits if it returns,
 * rolls back if it throws.
 */
export async function tx<T>(pool: Pool, work: (client: Client) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    // One round trip. The two limits are the database's own: if this process
    // is frozen or killed in the middle of a transaction, Postgres ends the
    // session after 15 s idle and so frees its row locks; and a statement
    // that waits longer than 15 s for a lock fails, which the caller treats
    // as a refusal. SET LOCAL lasts for this transaction only, so it also
    // works through PgBouncer.
    await client.query(TRANSACTION_START)
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // The connection is broken; release(true) below drops it.
      client.release(true)
      throw error
    }
    throw error
  } finally {
    // release() after release(true) throws, so check.
    try {
      client.release()
    } catch {
      // Already released above.
    }
  }
}
