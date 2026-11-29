// migrations/0005_retire_setup_tokens.sql: setup tokens made before it, by
// the version that passed the token as `context`, no longer work.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createSetupToken } from '../../src/decide/setup.ts'
import { Authenticator, Browser, registerPasskey } from '../helpers/login.ts'
import { countRows, passkeysOf, unusedTokens, useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

const FILE = '0005_retire_setup_tokens.sql'
const retire = readFileSync(join(import.meta.dirname, '..', '..', 'migrations', FILE), 'utf8')

const newBrowser = () => new Browser(f.app, f.config.shared.appOrigin)

describe('retiring the setup tokens made before setup tickets', () => {
  it('migrate has run it', async () => {
    const applied = await f.db.pool.query('SELECT 1 FROM schema_migrations WHERE name = $1', [FILE])
    expect(applied.rowCount).toBe(1)
  })

  it('a token made before it, ordinary or recovery, no longer works, and the verification rows are gone', async () => {
    const ordinary = await createSetupToken(f.db.pool, 'alice', false)
    const recovery = await createSetupToken(f.db.pool, 'bob', true)
    // A passkey challenge as the old version stored it, with a token in `context`.
    await f.db.pool.query(
      `INSERT INTO verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
       VALUES ('old', 'old', $1, clock_timestamp() + interval '5 minutes', clock_timestamp(), clock_timestamp())`,
      [JSON.stringify({ type: 'registration', context: ordinary })],
    )

    await f.db.pool.query(retire)

    expect(await unusedTokens(f, 'alice')).toBe(0)
    expect(await unusedTokens(f, 'bob')).toBe(0)
    expect((await f.db.pool.query('SELECT count(*)::int AS n FROM verification')).rows[0].n).toBe(0)
    for (const token of [ordinary, recovery]) {
      expect((await registerPasskey(newBrowser(), new Authenticator(), { token })).status).toBe(401)
    }
    expect(await countRows(f, 'passkey')).toBe(0)
  })

  it('a ticket made before it dies with its token', async () => {
    const token = await createSetupToken(f.db.pool, 'alice', false)
    const browser = newBrowser()
    const started = await browser.request('POST', '/api/auth/setup/start', { body: { token } })
    expect(started.status).toBe(200)
    const { ticket } = (await started.json()) as { ticket: string }

    await f.db.pool.query(retire)

    expect((await registerPasskey(browser, new Authenticator(), { context: ticket })).status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(0)
  })

  it('a token made after it works', async () => {
    await f.db.pool.query(retire)
    const token = await createSetupToken(f.db.pool, 'alice', false)
    expect((await registerPasskey(newBrowser(), new Authenticator(), { token })).status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(1)
  })
})
