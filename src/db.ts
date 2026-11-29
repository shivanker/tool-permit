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
  // A connection that is lost while a client is checked out must not crash
  // it either. pg emits `error` on the client then, and pg-pool takes its own
  // listener off a client while it is checked out, so with no listener of
  // ours that would be an uncaught exception. tx() adds its own listener;
  // this one covers clients that a library checks out (Kysely, for Better
  // Auth). The error still reaches the query that was waiting, and pg-pool
  // drops such a client when it is released (it is no longer queryable).
  pool.on('connect', (client) => {
    client.on('error', () => {})
  })
  return pool
}

const TRANSACTION_START = `BEGIN; SET LOCAL idle_in_transaction_session_timeout = '15s'; SET LOCAL lock_timeout = '15s'`

// The errors that were thrown at or after COMMIT was sent. Kept in a WeakSet
// rather than as a property on the error, so a library's error object is not
// changed and nothing is kept alive by it.
const commitAttempted = new WeakSet<object>()

/**
 * True if `error` came from tx() after COMMIT was sent. Then it is not known
 * whether the transaction committed: Postgres may have committed it and the
 * answer been lost on the way (the connection broke, a timeout fired). An
 * error for which this is false came before COMMIT was sent, so the
 * transaction certainly did not commit.
 */
export function commitWasAttempted(error: unknown): boolean {
  return typeof error === 'object' && error !== null && commitAttempted.has(error)
}

export interface TxOptions {
  /**
   * A limit for each statement of the transaction, in ms, kept by Postgres
   * (`SET LOCAL statement_timeout`). It covers the time a statement waits for
   * a lock too. A session-level setting would not do: through PgBouncer in
   * transaction mode, `SET` lands on whichever server connection ran it, and
   * pg's own `statement_timeout` option is a startup parameter, which
   * PgBouncer refuses. `SET LOCAL` lasts for this transaction only.
   */
  statementTimeoutMs?: number
}

/**
 * How much longer than its statement timeout tx() waits for the answer to
 * one of its round trips before it gives up on the connection. Postgres's
 * own timeout normally fires first and leaves the connection usable; this
 * one is for a connection that stays open and stops answering.
 */
const CLIENT_DEADLINE_MARGIN_MS = 1_000

/**
 * Runs `work` in one transaction on one connection. Commits if it returns,
 * rolls back if it throws. If the COMMIT itself fails, the error is marked
 * (see commitWasAttempted), because the transaction may have committed.
 *
 * With `statementTimeoutMs`, every round trip on the connection (BEGIN, each
 * statement of `work`, COMMIT, ROLLBACK) also has a limit kept by this
 * process: statementTimeoutMs + CLIENT_DEADLINE_MARGIN_MS. A round trip that
 * runs out of it fails, and the connection is dropped, not reused.
 */
export async function tx<T>(pool: Pool, work: (client: Client) => Promise<T>, options: TxOptions = {}): Promise<T> {
  let start = TRANSACTION_START
  let deadlineMs: number | undefined
  if (options.statementTimeoutMs !== undefined) {
    // SET takes no parameters, so the number is checked and written in.
    const ms = options.statementTimeoutMs
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('statementTimeoutMs must be a positive integer')
    start += `; SET LOCAL statement_timeout = ${ms}`
    deadlineMs = ms + CLIENT_DEADLINE_MARGIN_MS
  }
  const client = await pool.connect()
  // True once the connection can no longer be trusted: it was lost, or a
  // round trip ran out of time and its answer may still come. Such a client
  // is released with release(true), which closes it.
  let broken = false
  // pg-pool takes its own `error` listener off a client while it is checked
  // out. If the connection is lost now (the server or the network drops it),
  // pg emits `error` on the client; with no listener that is an uncaught
  // exception, which can end the process before the catch below runs. The
  // waiting query fails with the error as well, so all this listener has to
  // do is note it.
  const onError = () => {
    broken = true
  }
  client.on('error', onError)
  const restoreQuery = deadlineMs === undefined ? null : limitRoundTrips(client, deadlineMs, onError)
  let committing = false
  try {
    // One round trip. The two limits are the database's own: if this process
    // is frozen or killed in the middle of a transaction, Postgres ends the
    // session after 15 s idle and so frees its row locks; and a statement
    // that waits longer than 15 s for a lock fails, which the caller treats
    // as a refusal. SET LOCAL lasts for this transaction only, so it also
    // works through PgBouncer.
    await client.query(start)
    const result = await work(client)
    committing = true
    await client.query('COMMIT')
    return result
  } catch (caught) {
    let error = caught
    if (committing) {
      // From here on nobody may say that the transaction did not commit.
      if (typeof error !== 'object' || error === null) error = new Error(String(error))
      commitAttempted.add(error as object)
    }
    // A broken connection cannot roll back; closing it does (Postgres rolls
    // back a transaction whose session ends).
    if (!broken) {
      try {
        await client.query('ROLLBACK')
      } catch {
        broken = true
      }
    }
    throw error
  } finally {
    restoreQuery?.()
    // Taken off just before the release, which puts pg-pool's own listener back.
    client.removeListener('error', onError)
    client.release(broken)
  }
}

/**
 * Gives every query on `client` pg's `query_timeout` of `ms` (unless the
 * query sets its own), until the returned function is called. pg then fails
 * the query after `ms`, but the answer may still come later and the
 * connection is out of step, so `onTimeout` is called and the caller must
 * drop the connection. A query that fails only after about `ms` is taken for
 * a timeout, whatever the error says: that is the safe side.
 */
function limitRoundTrips(client: Client, ms: number, onTimeout: () => void): () => void {
  const ownQuery = Object.hasOwn(client, 'query')
  const previous = client.query
  const limited = (config: unknown, ...rest: unknown[]): unknown => {
    let limitedConfig = config
    if (typeof config === 'string') {
      limitedConfig = { text: config, query_timeout: ms }
    } else if (typeof config === 'object' && config !== null && typeof (config as { submit?: unknown }).submit !== 'function') {
      // A query config object. (An object with `submit` is a custom query, such as a cursor; it is passed on as it is.)
      if ((config as { query_timeout?: unknown }).query_timeout === undefined) limitedConfig = { ...config, query_timeout: ms }
    }
    const started = Date.now()
    const result = (previous as (...args: unknown[]) => unknown).call(client, limitedConfig, ...rest)
    if (result instanceof Promise) {
      // A second handler on the same promise: it rejects for the caller as before.
      result.then(undefined, () => {
        if (Date.now() - started >= ms - 50) onTimeout()
      })
    }
    return result
  }
  client.query = limited as typeof client.query
  return () => {
    if (ownQuery) client.query = previous
    else delete (client as { query?: unknown }).query
  }
}

/**
 * One statement on the pool with a limit of time kept by this process
 * (pg's `query_timeout`): after `timeoutMs` the promise rejects and the pool
 * drops the connection. Postgres does not learn of it, so use this only for
 * statements that cannot wait for a row lock (a plain SELECT); a statement
 * that can wait for a lock goes through tx() with `statementTimeoutMs`,
 * where Postgres itself cancels it.
 */
export async function queryWithin<R extends pg.QueryResultRow = pg.QueryResultRow>(
  db: Queryable,
  timeoutMs: number,
  text: string,
  values: unknown[],
): Promise<pg.QueryResult<R>> {
  // query_timeout is read by pg's client for each query, but @types/pg does not name it.
  const config = { text, values, query_timeout: timeoutMs } as pg.QueryConfig
  return db.query<R>(config)
}

/**
 * How long one statement of the agents' endpoint may take. The hold ends at
 * its deadline, and a statement that started just before it ends at most this
 * much later; so does a request whose client has gone.
 */
export const REQUEST_STATEMENT_TIMEOUT_MS = 5_000
