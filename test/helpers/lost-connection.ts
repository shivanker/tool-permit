// Real lost connections for tests: a transaction made to wait inside its
// COMMIT, so that a test can end its session from another connection
// (pg_terminate_backend) at that moment.

import pg from 'pg'
import type { Pool } from '../../src/db.ts'
import type { TestDatabase } from './db.ts'

/** The advisory lock that a gate's trigger waits for. */
const GATE_LOCK = 4242

/**
 * Makes every COMMIT of a transaction that inserted into `table` wait for an
 * advisory lock, which a separate session holds until `release`. A deferred
 * constraint trigger runs at COMMIT, so the wait is inside the COMMIT itself:
 * the client has sent it and waits for the answer. If `table` does not exist,
 * it is made with one column `id int`; otherwise the trigger is added to it,
 * and `release` takes it off again.
 */
export async function lockAtCommit(db: TestDatabase, table: string): Promise<{ release: () => Promise<void> }> {
  const trigger = `${table}_waits_at_commit`
  await db.pool.query(`CREATE TABLE IF NOT EXISTS ${table} (id int)`)
  await db.pool.query(
    `CREATE OR REPLACE FUNCTION wait_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN PERFORM pg_advisory_xact_lock(${GATE_LOCK}); RETURN NULL; END $$`,
  )
  await db.pool.query(
    `CREATE CONSTRAINT TRIGGER ${trigger} AFTER INSERT ON ${table}
       DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wait_at_commit()`,
  )
  const holder = new pg.Client({ connectionString: db.url })
  holder.on('error', () => {})
  await holder.connect()
  await holder.query('SELECT pg_advisory_lock($1)', [GATE_LOCK])
  return {
    async release() {
      await holder.end().catch(() => {})
      await db.pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`)
    },
  }
}

/** The pid of the one backend of this database that matches `where` (SQL over pg_stat_activity), once there is one. */
export async function waitForBackend(pool: Pool, where: string): Promise<number> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = await pool.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND ${where}`,
    )
    if (result.rows.length === 1) return (result.rows[0] as { pid: number }).pid
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`no backend matched: ${where}`)
}
