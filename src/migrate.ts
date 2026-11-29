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
 * points at it. But it loses what would let someone act as it: its sessions
 * and its unused setup links are deleted (src/decide/auth.ts also refuses
 * them, for the time before this runs). Its passkeys stay. They give nothing
 * while the profile is not configured, and if the profile is put back, its
 * owner can sign in with them again rather than need a new setup link.
 *
 * Each profile also gets its login user (Better Auth's `user` table). This is
 * the only way a user is ever made: Better Auth's own hook refuses to create
 * one (src/decide/auth.ts). The email column is required and unique in
 * Better Auth's schema, but nothing sends mail, so it holds a placeholder
 * address under the reserved `.invalid` domain.
 */
export async function syncProfiles(pool: Pool, profiles: Profile[]): Promise<void> {
  for (const profile of profiles) {
    await tx(pool, async (client) => {
      await client.query(
        `INSERT INTO profiles (name, display_name) VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET display_name = EXCLUDED.display_name`,
        [profile.name, profile.displayName],
      )
      await client.query(
        `INSERT INTO "user" (id, name, email, "emailVerified", profile, "createdAt", "updatedAt")
         VALUES (gen_random_uuid()::text, $2, $1 || '@profiles.invalid', false, $1, clock_timestamp(), clock_timestamp())
         ON CONFLICT (profile) DO UPDATE SET name = EXCLUDED.name, "updatedAt" = clock_timestamp()
           WHERE "user".name IS DISTINCT FROM EXCLUDED.name`,
        [profile.name, profile.displayName],
      )
    })
  }

  const names = profiles.map((profile) => profile.name)
  await tx(pool, async (client) => {
    await client.query(
      `DELETE FROM session WHERE "userId" IN (SELECT id FROM "user" WHERE NOT (profile = ANY($1::text[])))`,
      [names],
    )
    await client.query('DELETE FROM setup_tokens WHERE used_at IS NULL AND NOT (profile = ANY($1::text[]))', [names])
  })
}
