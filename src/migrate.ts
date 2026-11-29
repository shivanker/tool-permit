// Runs the SQL files in migrations/ in order, each one once, each in its own
// transaction. Then makes sure that every profile in the configuration exists.

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Profile } from './config.ts'
import { type Pool, tx } from './db.ts'

const migrationsDir = join(import.meta.dirname, '..', 'migrations')

/** A fixed number for the lock that keeps two migrations from running at once. */
const LOCK_ID = 7_301_002

export async function migrate(pool: Pool): Promise<string[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`)
  const files = readdirSync(migrationsDir)
    .filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file))
    .sort()
  const applied: string[] = []
  for (const file of files) {
    const ran = await tx(pool, async (client) => {
      // A lock for this transaction only, which also works through PgBouncer.
      await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID])
      const done = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [file])
      if (done.rowCount !== 0) return false
      await client.query(readFileSync(join(migrationsDir, file), 'utf8'))
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file])
      return true
    })
    if (ran) applied.push(file)
  }
  return applied
}

/**
 * Makes a row for each profile in the configuration, and updates its display
 * name. A profile that is no longer in the configuration stays: its history
 * points at it.
 */
export async function syncProfiles(pool: Pool, profiles: Profile[]): Promise<void> {
  for (const profile of profiles) {
    await pool.query(
      `INSERT INTO profiles (name, display_name) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET display_name = EXCLUDED.display_name`,
      [profile.name, profile.displayName],
    )
  }
}
