// Setup links: guarantee 15, "a setup token works once, and using one kills
// the profile's other tokens". See docs/design.md, "Owner login".

import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createSetupToken } from '../../src/decide/setup.ts'
import { Authenticator, Browser, enrol, registerPasskey, signIn, signInWithPasskey, startSetup, ticketFor } from '../helpers/login.ts'
import { countRows, passkeysOf, sessionProfile, unusedTokens, useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

const newBrowser = () => new Browser(f.app, f.config.shared.appOrigin)
const link = (profile: string, recover = false) => createSetupToken(f.db.pool, profile, recover)

/** The first half of a registration through a link: the ticket, the options and the authenticator's answer. `verify` sends it. */
async function startRegistration(token: string) {
  const browser = newBrowser()
  const ticket = await ticketFor(browser, token)
  const options = await browser.request('GET', '/api/auth/passkey/generate-register-options', { query: { context: ticket } })
  expect(options.status).toBe(200)
  const response = new Authenticator().create(f.config.shared.appOrigin, await options.json())
  return {
    browser,
    verify: () => browser.request('POST', '/api/auth/passkey/verify-registration', { body: { response, createSession: true } }),
  }
}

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

describe('setup links', () => {
  it('a link enrols a passkey and signs the browser in', async () => {
    const token = await link('alice')
    const browser = newBrowser()
    const response = await registerPasskey(browser, new Authenticator(), { token })
    expect(response.status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(1)
    expect(await passkeysOf(f, 'bob')).toBe(0)
    expect(await sessionProfile(f, browser.cookieHeader())).toBe('alice')
    expect(await unusedTokens(f, 'alice')).toBe(0)
  })

  it('the same link a second time fails', async () => {
    const token = await link('alice')
    expect((await registerPasskey(newBrowser(), new Authenticator(), { token })).status).toBe(200)

    const again = newBrowser()
    const response = await registerPasskey(again, new Authenticator(), { token })
    expect(response.status).toBe(401)
    expect(again.sessionCookie()).toBeUndefined()
    expect(await passkeysOf(f, 'alice')).toBe(1)
  })

  it('the same link a second time fails even after the registration options were fetched while it was unused', async () => {
    // Both browsers get options while the token is unused; only the first
    // verification may succeed. This is the check in the transaction, not
    // the one when the options were made.
    const token = await link('alice')
    const [first, second] = await Promise.all([startRegistration(token), startRegistration(token)])
    expect((await first.verify()).status).toBe(200)
    const refusal = await second.verify()
    expect(refusal.status).toBe(401)
    expect(await refusal.json()).toMatchObject({ message: 'not allowed' })
    expect(await passkeysOf(f, 'alice')).toBe(1)
    expect(await countRows(f, 'session')).toBe(1)
  })

  it('two registrations with one link at the same moment: exactly one succeeds', async () => {
    const token = await link('alice')
    const [first, second] = await Promise.all([startRegistration(token), startRegistration(token)])

    // Make both verifications overlap for certain: hold a lock on the token
    // rows from outside, which each registration needs when it marks the
    // tokens used. Release it only when both requests are waiting on a lock.
    // With the profile lock in place, one waits for the token rows and the
    // other for the profile; without it, both would read the token as unused
    // and both would succeed.
    const blocker = new pg.Client({ connectionString: f.db.url })
    await blocker.connect()
    try {
      await blocker.query('BEGIN')
      await blocker.query(`SELECT 1 FROM setup_tokens WHERE profile = 'alice' FOR UPDATE`)
      const results = Promise.all([first.verify(), second.verify()])
      await waitForLockWaiters(blocker, 2)
      await blocker.query('COMMIT')
      const statuses = (await results).map((result) => result.status).sort()
      expect(statuses).toEqual([200, 401])
    } finally {
      await blocker.end()
    }
    expect(await passkeysOf(f, 'alice')).toBe(1)
    expect(await countRows(f, 'session')).toBe(1)
  })

  it('an expired link fails, by the database clock', async () => {
    const token = await link('alice')
    await f.db.pool.query(`UPDATE setup_tokens SET expires_at = clock_timestamp() - interval '1 second'`)
    const response = await registerPasskey(newBrowser(), new Authenticator(), { token })
    expect(response.status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(0)
  })

  it('a link that expires between the options and the verification fails', async () => {
    const token = await link('alice')
    const browser = newBrowser()
    const ticket = await ticketFor(browser, token)
    const options = await browser.request('GET', '/api/auth/passkey/generate-register-options', { query: { context: ticket } })
    expect(options.status).toBe(200)
    await f.db.pool.query(`UPDATE setup_tokens SET expires_at = clock_timestamp() - interval '1 second'`)
    const response = new Authenticator().create(f.config.shared.appOrigin, await options.json())
    const verify = await browser.request('POST', '/api/auth/passkey/verify-registration', { body: { response, createSession: true } })
    expect(verify.status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(0)
    expect(await countRows(f, 'session')).toBe(0)
  })

  it('a made-up token fails, and so does a registration without a token or session', async () => {
    await link('alice')
    for (const token of [randomBytes(32).toString('base64url'), 'x', `${randomBytes(32).toString('base64url')}A`, '']) {
      const response = await registerPasskey(newBrowser(), new Authenticator(), { token })
      expect(response.status).not.toBe(200)
    }
    const response = await registerPasskey(newBrowser(), new Authenticator())
    expect(response.status).not.toBe(200)
    expect(await countRows(f, 'passkey')).toBe(0)
    expect(await countRows(f, 'session')).toBe(0)
    expect(await unusedTokens(f, 'alice')).toBe(1)
  })

  it('two links made before either was used: after the first is used the second is dead', async () => {
    const first = await link('alice')
    const second = await link('alice')
    expect((await registerPasskey(newBrowser(), new Authenticator(), { token: first })).status).toBe(200)
    expect(await unusedTokens(f, 'alice')).toBe(0)

    const response = await registerPasskey(newBrowser(), new Authenticator(), { token: second })
    expect(response.status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(1)
  })

  it('an ordinary link whose options were made before the profile had a passkey is refused once it has one', async () => {
    const early = await link('alice')
    const pending = await startRegistration(early)
    // A passkey appears by another way than this link (as by a recovery
    // link in another browser). Inserted directly, so the token, its ticket
    // and the nonce stay live, and only the "the profile has no passkey"
    // condition can refuse what follows.
    await f.db.pool.query(
      `INSERT INTO passkey (id, name, "publicKey", "userId", "credentialID", counter, "deviceType", "backedUp", transports, "createdAt")
       SELECT 'other-passkey', 'other', 'AAAA', u.id, 'other-credential', 0, 'singleDevice', false, '', clock_timestamp()
       FROM "user" u WHERE u.profile = 'alice'`,
    )
    expect(await unusedTokens(f, 'alice')).toBe(1)
    expect((await f.db.pool.query(`SELECT count(*)::int AS n FROM setup_tickets WHERE profile = 'alice'`)).rows[0].n).toBe(1)

    const response = await pending.verify()
    expect(response.status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(1)
    expect(await countRows(f, 'session')).toBe(0)
    expect(await unusedTokens(f, 'alice')).toBe(1)
  })

  it('the control: the same steps without the competing passkey enrol', async () => {
    const early = await link('alice')
    const pending = await startRegistration(early)
    expect((await pending.verify()).status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(1)
  })

  it('using a link of one profile does not touch the links of another', async () => {
    const alice = await link('alice')
    await link('bob')
    expect((await registerPasskey(newBrowser(), new Authenticator(), { token: alice })).status).toBe(200)
    expect(await unusedTokens(f, 'bob')).toBe(1)
  })

  it('a second passkey can be added right after setup, while signed in', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const response = await registerPasskey(browser, new Authenticator())
    expect(response.status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(2)
    // The browser is still signed in, now with the new session; the old one is gone.
    expect(await sessionProfile(f, browser.cookieHeader())).toBe('alice')
    expect(await countRows(f, 'session')).toBe(1)
  })

  it('a fifth passkey is refused (at most 4)', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    for (let n = 2; n <= 4; n++) {
      expect((await registerPasskey(browser, new Authenticator())).status).toBe(200)
    }
    expect(await passkeysOf(f, 'alice')).toBe(4)
    const response = await registerPasskey(browser, new Authenticator())
    expect(response.status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(4)
  })

  it('a recovery link works when the profile has four passkeys already, and leaves one', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    for (let n = 2; n <= 4; n++) expect((await registerPasskey(browser, new Authenticator())).status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(4)
    const recovered = newBrowser()
    expect((await registerPasskey(recovered, new Authenticator(), { token: await link('alice', true) })).status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(1)
    expect(await sessionProfile(f, recovered.cookieHeader())).toBe('alice')
  })

  it('registration options made in one session cannot be verified in another', async () => {
    const { browser: first, authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const second = await signIn(f.app, f.config, authenticator)
    const options = await first.request('GET', '/api/auth/passkey/generate-register-options')
    expect(options.status).toBe(200)
    const response = new Authenticator().create(f.config.shared.appOrigin, await options.json())
    // The second browser sends the first one's challenge cookie, with its own session.
    for (const [name, value] of first.cookies) if (!name.endsWith('.session_token')) second.cookies.set(name, value)
    const verify = await second.request('POST', '/api/auth/passkey/verify-registration', { body: { response, createSession: true } })
    expect(verify.status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(1)

    // The refused try used up the challenge. The control: the same steps
    // with the options verified in the session that made them work.
    expect((await registerPasskey(first, new Authenticator())).status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(2)
  })

  it('a session that is no longer fresh cannot add a passkey', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    await f.db.pool.query(`UPDATE session SET "createdAt" = clock_timestamp() - interval '11 minutes'`)
    const response = await registerPasskey(browser, new Authenticator())
    expect(response.status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(1)
  })

  it('a session that was signed out between the options and the verification cannot add a passkey', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const options = await browser.request('GET', '/api/auth/passkey/generate-register-options')
    expect(options.status).toBe(200)
    const response = new Authenticator().create(f.config.shared.appOrigin, await options.json())
    // Signed out elsewhere (the row is gone), while this browser still sends the cookie.
    await f.db.pool.query('DELETE FROM session')
    const verify = await browser.request('POST', '/api/auth/passkey/verify-registration', { body: { response, createSession: true } })
    expect(verify.status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(1)
  })

  it('a sign-out that commits while the verification runs stops the passkey from being added', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const options = await browser.request('GET', '/api/auth/passkey/generate-register-options')
    const response = new Authenticator().create(f.config.shared.appOrigin, await options.json())

    // Hold the session row from outside, as a sign-out in progress does, so
    // the verification reaches its claim of the session and waits there.
    // Then sign out and let it go on: it must see the session gone.
    const signOut = new pg.Client({ connectionString: f.db.url })
    await signOut.connect()
    try {
      await signOut.query('BEGIN')
      await signOut.query('SELECT 1 FROM session FOR UPDATE')
      const verify = browser.request('POST', '/api/auth/passkey/verify-registration', { body: { response, createSession: true } })
      await waitForLockWaiters(signOut, 1)
      await signOut.query('DELETE FROM session')
      await signOut.query('COMMIT')
      expect((await verify).status).toBe(401)
    } finally {
      await signOut.end()
    }
    expect(await passkeysOf(f, 'alice')).toBe(1)
    expect(await countRows(f, 'session')).toBe(0)
  })

  it('a recovery link works for an enrolled profile, and an ordinary one does not', async () => {
    await enrol(f.app, f.db.pool, f.config, 'alice')

    const ordinary = await link('alice')
    expect((await registerPasskey(newBrowser(), new Authenticator(), { token: ordinary })).status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(1)

    const recovery = await link('alice', true)
    const browser = newBrowser()
    expect((await registerPasskey(browser, new Authenticator(), { token: recovery })).status).toBe(200)
    expect(await sessionProfile(f, browser.cookieHeader())).toBe('alice')
    // The recovery used every unused link of the profile, the ordinary one too.
    expect(await unusedTokens(f, 'alice')).toBe(0)
  })

  it('a recovery link ends the passkeys and sessions there were, and nothing of another profile', async () => {
    const lost = await enrol(f.app, f.db.pool, f.config, 'alice')
    const backup = new Authenticator()
    expect((await registerPasskey(lost.browser, backup)).status).toBe(200)
    const otherSession = await signIn(f.app, f.config, lost.authenticator)
    const bob = await enrol(f.app, f.db.pool, f.config, 'bob')
    expect(await passkeysOf(f, 'alice')).toBe(2)

    const browser = newBrowser()
    const found = new Authenticator()
    expect((await registerPasskey(browser, found, { token: await link('alice', true) })).status).toBe(200)

    // Only the new passkey and the new session are left.
    expect(await passkeysOf(f, 'alice')).toBe(1)
    expect(await sessionProfile(f, browser.cookieHeader())).toBe('alice')
    expect(await sessionProfile(f, lost.browser.cookieHeader())).toBeNull()
    expect(await sessionProfile(f, otherSession.cookieHeader())).toBeNull()
    expect((await signInWithPasskey(newBrowser(), lost.authenticator)).status).not.toBe(200)
    expect((await signInWithPasskey(newBrowser(), backup)).status).not.toBe(200)
    expect((await signInWithPasskey(newBrowser(), found)).status).toBe(200)
    // Bob is not touched.
    expect(await passkeysOf(f, 'bob')).toBe(1)
    expect(await sessionProfile(f, bob.cookie)).toBe('bob')
  })

  it('a recovery that fails after its deletes keeps the passkeys and sessions there were', async () => {
    const { browser: before } = await enrol(f.app, f.db.pool, f.config, 'alice')
    await f.db.pool.query(`
      CREATE FUNCTION refuse_session() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'no sessions in this test'; END $$;
      CREATE TRIGGER refuse_session BEFORE INSERT ON session FOR EACH ROW EXECUTE FUNCTION refuse_session();`)
    try {
      const response = await registerPasskey(newBrowser(), new Authenticator(), { token: await link('alice', true) })
      expect(response.status).toBe(500)
    } finally {
      await f.db.pool.query('DROP TRIGGER refuse_session ON session; DROP FUNCTION refuse_session()')
    }
    expect(await passkeysOf(f, 'alice')).toBe(1)
    expect(await sessionProfile(f, before.cookieHeader())).toBe('alice')
    expect(await unusedTokens(f, 'alice')).toBe(1)
  })

  it('an ordinary enrolment deletes nothing', async () => {
    const bob = await enrol(f.app, f.db.pool, f.config, 'bob')
    const browser = newBrowser()
    expect((await registerPasskey(browser, new Authenticator(), { token: await link('alice') })).status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(1)
    expect(await passkeysOf(f, 'bob')).toBe(1)
    expect(await sessionProfile(f, bob.cookie)).toBe('bob')
    expect(await countRows(f, 'session')).toBe(2)
  })

  it('a backup passkey added while signed in deletes no other passkey', async () => {
    const { browser, authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    expect((await registerPasskey(browser, new Authenticator())).status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(2)
    expect((await signInWithPasskey(newBrowser(), authenticator)).status).toBe(200)
  })

  it('a failed registration leaves no passkey, no session and an unused token', async () => {
    const token = await link('alice')
    // The authenticator answers for another origin, so Better Auth's check fails.
    const response = await registerPasskey(newBrowser(), new Authenticator(), { token, origin: 'http://evil.localhost:7400' })
    expect(response.status).toBe(400)
    expect(await countRows(f, 'passkey')).toBe(0)
    expect(await countRows(f, 'session')).toBe(0)
    expect(await unusedTokens(f, 'alice')).toBe(1)
  })

  it('a registration that fails after the token check rolls back the token, the passkey and the session together', async () => {
    // Make creating the session fail. It happens after our check has marked
    // the tokens used and after the passkey is inserted, in the same
    // transaction, so everything must roll back.
    await f.db.pool.query(`
      CREATE FUNCTION refuse_session() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'no sessions in this test'; END $$;
      CREATE TRIGGER refuse_session BEFORE INSERT ON session FOR EACH ROW EXECUTE FUNCTION refuse_session();`)
    try {
      const token = await link('alice')
      const response = await registerPasskey(newBrowser(), new Authenticator(), { token })
      expect(response.status).toBe(500)
      expect(await countRows(f, 'passkey')).toBe(0)
      expect(await countRows(f, 'session')).toBe(0)
      expect(await unusedTokens(f, 'alice')).toBe(1)
    } finally {
      await f.db.pool.query('DROP TRIGGER refuse_session ON session; DROP FUNCTION refuse_session()')
    }
  })

  it('a registration without createSession is refused, so the token check always commits with the passkey', async () => {
    // Better Auth opens its transaction only when it creates a session. We
    // refuse to check a token outside it.
    const token = await link('alice')
    const response = await registerPasskey(newBrowser(), new Authenticator(), { token, createSession: false })
    expect(response.status).toBe(401)
    expect(await countRows(f, 'passkey')).toBe(0)
    expect(await unusedTokens(f, 'alice')).toBe(1)
  })

  it('a link opened in a signed-in browser is refused with signed_in, for another profile and for its own', async () => {
    const { browser, authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const bobToken = await link('bob')
    const aliceRecovery = await link('alice', true)
    for (const token of [bobToken, aliceRecovery]) {
      const response = await startSetup(browser, token)
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: 'signed in', code: 'signed_in' })
      // No nonce cookie with the refusal (and, below, no ticket).
      expect(response.headers.getSetCookie()).toEqual([])
    }
    expect((await f.db.pool.query('SELECT count(*)::int AS n FROM setup_tickets')).rows[0].n).toBe(0)
    // Nothing was added, used or revoked.
    expect(await passkeysOf(f, 'alice')).toBe(1)
    expect(await passkeysOf(f, 'bob')).toBe(0)
    expect(await unusedTokens(f, 'bob')).toBe(1)
    expect(await unusedTokens(f, 'alice')).toBe(1)
    expect(await sessionProfile(f, browser.cookieHeader())).toBe('alice')
    expect((await signInWithPasskey(newBrowser(), authenticator)).status).toBe(200)
  })

  it('a ticket fetched before signing in cannot register a passkey once the browser is signed in', async () => {
    const alice = await enrol(f.app, f.db.pool, f.config, 'alice')
    for (const [profile, recover] of [['bob', false], ['alice', true]] as const) {
      const token = await link(profile, recover)
      // The ticket and its nonce cookie first, then a session in the same browser.
      const browser = newBrowser()
      const ticket = await ticketFor(browser, token)
      expect((await signInWithPasskey(browser, alice.authenticator)).status).toBe(200)

      // Signed in, Better Auth registers for the session's user and would
      // ignore the ticket; the server refuses instead.
      const response = await registerPasskey(browser, new Authenticator(), { context: ticket })
      expect(response.status).toBe(401)
      expect(await passkeysOf(f, 'alice')).toBe(1)
      expect(await passkeysOf(f, 'bob')).toBe(0)
      expect(await unusedTokens(f, profile)).toBe(1)
      // The session that was there is kept: the refusal rolled back the claim of it.
      expect(await sessionProfile(f, browser.cookieHeader())).toBe('alice')
      await f.db.pool.query('UPDATE setup_tokens SET used_at = clock_timestamp()')
    }
    expect((await signInWithPasskey(newBrowser(), alice.authenticator)).status).toBe(200)
  })
})
