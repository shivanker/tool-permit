// A sign-in that is in flight while a recovery link is used. The passkey
// plugin checks the credential and creates the session in separate steps; a
// recovery that commits between them must still leave the lost device
// signed out. See `verifySignIn` in src/decide/auth.ts.

import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createSetupToken } from '../../src/decide/setup.ts'
import { Authenticator, Browser, enrol, registerPasskey, signInWithPasskey } from '../helpers/login.ts'
import { countRows, passkeysOf, sessionProfile, useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

const newBrowser = () => new Browser(f.app, f.config.shared.appOrigin)

/** The advisory lock that holds back a session insert while `session_gate` has a row. */
const GATE_LOCK = 4242

/** Waits until `count` other connections to the database wait on a lock. */
async function waitForLockWaiters(client: pg.Client, count: number): Promise<void> {
  for (let tries = 0; tries < 200; tries++) {
    const result = await client.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
    )
    if (result.rows[0].n >= count) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`fewer than ${count} connections waited on a lock`)
}

/**
 * A trigger that, while `session_gate` has a row, makes every session insert
 * wait for the advisory lock GATE_LOCK. The plugin inserts the session as
 * the last step of a sign-in, after it has found and verified the
 * credential and updated its counter, so this stops a sign-in exactly in
 * the gap the fix is about.
 */
async function installGate(): Promise<void> {
  await f.db.pool.query(`
    CREATE TABLE session_gate (closed boolean);
    CREATE FUNCTION session_gate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM session_gate) THEN PERFORM pg_advisory_xact_lock_shared(${GATE_LOCK}); END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER session_gate BEFORE INSERT ON session FOR EACH ROW EXECUTE FUNCTION session_gate();`)
}

async function removeGate(): Promise<void> {
  await f.db.pool.query('DROP TRIGGER IF EXISTS session_gate ON session; DROP FUNCTION IF EXISTS session_gate(); DROP TABLE IF EXISTS session_gate')
}

describe('a sign-in in flight during a recovery', () => {
  it('a recovery that commits between the credential check and the session insert leaves the lost device signed out', async () => {
    const lost = await enrol(f.app, f.db.pool, f.config, 'alice')
    await f.db.pool.query('DELETE FROM session')
    const recoveryToken = await createSetupToken(f.db.pool, 'alice', true)

    await installGate()
    const holder = new pg.Client({ connectionString: f.db.url })
    await holder.connect()
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [GATE_LOCK])
      await holder.query('INSERT INTO session_gate VALUES (true)')

      // The thief signs in with the lost device. Better Auth has verified
      // the credential when the session insert waits at the gate.
      const thief = newBrowser()
      const signingIn = signInWithPasskey(thief, lost.authenticator)
      await waitForLockWaiters(holder, 1)

      // Meanwhile the owner uses the recovery link. The gate is open again
      // for this registration's own session; the thief's insert still waits.
      await holder.query('DELETE FROM session_gate')
      const owner = newBrowser()
      const found = new Authenticator()
      expect((await registerPasskey(owner, found, { token: recoveryToken })).status).toBe(200)
      expect(await passkeysOf(f, 'alice')).toBe(1)

      // Now the thief's sign-in goes on and inserts its session.
      await holder.query('SELECT pg_advisory_unlock($1)', [GATE_LOCK])
      const response = await signingIn
      expect(response.status).toBe(401)
      expect(thief.sessionCookie()).toBeUndefined()

      // Only the owner's session is left, and the lost device stays out.
      expect(await countRows(f, 'session')).toBe(1)
      expect(await sessionProfile(f, owner.cookieHeader())).toBe('alice')
      expect((await signInWithPasskey(newBrowser(), lost.authenticator)).status).not.toBe(200)
    } finally {
      await holder.end()
      await removeGate()
    }
  })

  it('the control: the same held sign-in without a recovery signs in', async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    await installGate()
    const holder = new pg.Client({ connectionString: f.db.url })
    await holder.connect()
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [GATE_LOCK])
      await holder.query('INSERT INTO session_gate VALUES (true)')
      const browser = newBrowser()
      const signingIn = signInWithPasskey(browser, authenticator)
      await waitForLockWaiters(holder, 1)
      await holder.query('DELETE FROM session_gate')
      await holder.query('SELECT pg_advisory_unlock($1)', [GATE_LOCK])
      expect((await signingIn).status).toBe(200)
      expect(await sessionProfile(f, browser.cookieHeader())).toBe('alice')
    } finally {
      await holder.end()
      await removeGate()
    }
  })

  it('a sign-in with a credential that is gone by the time of the check is refused and its session deleted', async () => {
    // The same check, made to fail without a race: a trigger deletes the
    // credential as the session is inserted.
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    await f.db.pool.query('DELETE FROM session')
    await f.db.pool.query(`
      CREATE FUNCTION drop_passkeys() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN DELETE FROM passkey WHERE "userId" = NEW."userId"; RETURN NEW; END $$;
      CREATE TRIGGER drop_passkeys AFTER INSERT ON session FOR EACH ROW EXECUTE FUNCTION drop_passkeys();`)
    try {
      const browser = newBrowser()
      const response = await signInWithPasskey(browser, authenticator)
      expect(response.status).toBe(401)
      expect(response.headers.getSetCookie().some((line) => line.includes('session_token'))).toBe(false)
      expect(browser.sessionCookie()).toBeUndefined()
      expect(await countRows(f, 'session')).toBe(0)
    } finally {
      await f.db.pool.query('DROP TRIGGER drop_passkeys ON session; DROP FUNCTION drop_passkeys()')
    }
  })

  it('a sign-in whose body has the credential id twice is refused before Better Auth reads it', async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    await f.db.pool.query('DELETE FROM session')
    const browser = newBrowser()
    const options = await browser.request('GET', '/api/auth/passkey/generate-authenticate-options')
    const signed = authenticator.get(f.config.shared.appOrigin, await options.json())
    const json = JSON.stringify({ response: signed })
    const doubled = json.replace('{"response":{', '{"response":{"id":"someone-else",')
    const response = await f.app.request(`${f.config.shared.appOrigin}/api/auth/passkey/verify-authentication`, {
      method: 'POST',
      headers: {
        host: new URL(f.config.shared.appOrigin).host,
        origin: f.config.shared.appOrigin,
        'content-type': 'application/json',
        'x-forwarded-for': browser.ip,
        cookie: browser.cookieHeader(),
      },
      body: doubled,
    })
    expect(response.status).toBe(401)
    expect(await countRows(f, 'session')).toBe(0)
  })
})
