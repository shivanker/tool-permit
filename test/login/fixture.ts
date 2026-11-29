// What the login tests share: a database, the app built on it, and ways to
// look at the login's tables.

import type { Hono } from 'hono'
import { afterAll, afterEach, beforeAll, expect } from 'vitest'
import { createApp } from '../../src/create-app.ts'
import type { Config } from '../../src/config.ts'
import { createLogger } from '../../src/core/log.ts'
import { syncProfiles } from '../../src/migrate.ts'
import { testConfig } from '../helpers/config.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'

export interface LoginFixture {
  db: TestDatabase
  config: Config
  app: Hono
  /** Every log line the app wrote. */
  logLines: string[]
}

/**
 * Sets up a database with the profiles alice and bob and the app on it, and
 * empties the login's tables after each test. After the last test it checks
 * that the `user` table still holds exactly the two users that `migrate`
 * made: no request in the file created one.
 */
export function useLoginFixture(overrides: Record<string, string | undefined> = {}): LoginFixture {
  const fixture = {} as LoginFixture
  beforeAll(async () => {
    fixture.db = await createTestDatabase()
    fixture.config = testConfig(fixture.db.url, overrides)
    await syncProfiles(fixture.db.pool, fixture.config.shared.profiles)
    fixture.logLines = []
    fixture.app = createApp({
      config: fixture.config,
      pool: fixture.db.pool,
      log: createLogger((line) => fixture.logLines.push(line)),
    })
  })
  afterEach(async () => {
    await fixture.db.pool.query('DELETE FROM passkey; DELETE FROM session; DELETE FROM setup_tokens; DELETE FROM "rateLimit"; DELETE FROM verification')
  })
  afterAll(async () => {
    if (fixture.db === undefined) return
    try {
      const users = await fixture.db.pool.query('SELECT profile FROM "user" ORDER BY profile')
      expect(users.rows.map((row) => row.profile)).toEqual(['alice', 'bob'])
    } finally {
      await fixture.db.drop()
    }
  })
  return fixture
}

export async function countRows(fixture: LoginFixture, table: 'passkey' | 'session' | 'user' | 'account'): Promise<number> {
  const result = await fixture.db.pool.query(`SELECT count(*)::int AS n FROM "${table}"`)
  return result.rows[0].n
}

/** The setup tokens of a profile that are still unused. */
export async function unusedTokens(fixture: LoginFixture, profile: string): Promise<number> {
  const result = await fixture.db.pool.query(
    'SELECT count(*)::int AS n FROM setup_tokens WHERE profile = $1 AND used_at IS NULL',
    [profile],
  )
  return result.rows[0].n
}

export async function passkeysOf(fixture: LoginFixture, profile: string): Promise<number> {
  const result = await fixture.db.pool.query(
    'SELECT count(*)::int AS n FROM passkey p JOIN "user" u ON u.id = p."userId" WHERE u.profile = $1',
    [profile],
  )
  return result.rows[0].n
}

/** The profile of the session the browser's cookie names, by asking the server. */
export async function sessionProfile(fixture: LoginFixture, cookie: string): Promise<string | null> {
  const response = await fixture.app.request(`${fixture.config.shared.appOrigin}/api/auth/get-session`, {
    headers: { host: new URL(fixture.config.shared.appOrigin).host, cookie },
  })
  if (response.status !== 200) return null
  const body = (await response.json()) as { user?: { profile?: string } } | null
  return body?.user?.profile ?? null
}
