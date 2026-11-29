// A profile that was removed from the configuration. Its rows stay in the
// database for history, but it gives nothing: no session counts, no new
// session is made, no setup link works, none can be made. Put back, it
// works again. See docs/design.md, "Owner login".

import { describe, expect, it, vi } from 'vitest'
import type { Config } from '../../src/config.ts'
import { createApp } from '../../src/create-app.ts'
import { createLogger } from '../../src/core/log.ts'
import { createAuth } from '../../src/decide/auth.ts'
import { createSetupToken, setupLinkCommand } from '../../src/decide/setup.ts'
import { syncProfiles } from '../../src/migrate.ts'
import { Authenticator, Browser, enrol, registerPasskey, signInWithPasskey } from '../helpers/login.ts'
import { countRows, passkeysOf, unusedTokens, useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

/** The fixture's configuration with bob removed. The same secrets, so cookies made by one app are read by the other. */
function withoutBob(): Config {
  return { ...f.config, shared: { ...f.config.shared, profiles: f.config.shared.profiles.filter((p) => p.name !== 'bob') } }
}

const quiet = createLogger(() => {})
const authFor = (config: Config) => createAuth({ config: config.shared, pool: f.db.pool, log: quiet })
const appFor = (config: Config) => createApp({ config, pool: f.db.pool, log: quiet })
const request = (cookie: string) => new Request(`${f.config.shared.appOrigin}/api/me`, { headers: { cookie } })

describe('a profile removed from the configuration', () => {
  it('an existing session stops counting at once, before migrate runs', async () => {
    const { cookie } = await enrol(f.app, f.db.pool, f.config, 'bob')
    const alice = await enrol(f.app, f.db.pool, f.config, 'alice')
    // The control: with bob configured, the session counts.
    expect((await authFor(f.config).getSession(request(cookie)))?.profile).toBe('bob')

    const removed = authFor(withoutBob())
    expect(await removed.getSession(request(cookie))).toBeNull()
    // Alice, still configured, is not affected.
    expect((await removed.getSession(request(alice.cookie)))?.profile).toBe('alice')
  })

  it("Better Auth's own session routes answer a session of it as signed out, and it can still sign out", async () => {
    const bob = await enrol(f.app, f.db.pool, f.config, 'bob')
    const alice = await enrol(f.app, f.db.pool, f.config, 'alice')
    const get = (app: ReturnType<typeof appFor>, path: string, cookie: string | null) =>
      app.request(`${f.config.shared.appOrigin}/api/auth${path}`, {
        headers: { host: new URL(f.config.shared.appOrigin).host, ...(cookie === null ? {} : { cookie }) },
      })

    // The control: with bob configured, both routes answer for him.
    const configured = appFor(f.config)
    expect(((await (await get(configured, '/get-session', bob.cookie)).json()) as { user: { profile: string } }).user.profile).toBe('bob')
    const listed = await get(configured, '/passkey/list-user-passkeys', bob.cookie)
    expect(listed.status).toBe(200)
    expect(await listed.json()).toHaveLength(1)

    // Removed: the same answers as with no cookie at all.
    const removed = appFor(withoutBob())
    for (const path of ['/get-session', '/passkey/list-user-passkeys']) {
      const signedOut = await get(removed, path, null)
      const answer = await get(removed, path, bob.cookie)
      expect(answer.status).toBe(signedOut.status)
      expect(await answer.text()).toBe(await signedOut.text())
    }
    expect((await get(removed, '/passkey/list-user-passkeys', bob.cookie)).status).toBe(401)
    // Alice, still configured, is not affected.
    expect(((await (await get(removed, '/get-session', alice.cookie)).json()) as { user: { profile: string } }).user.profile).toBe('alice')
    expect((await get(removed, '/passkey/list-user-passkeys', alice.cookie)).status).toBe(200)

    // Sign-out still ends bob's session.
    const moved = new Browser(removed, f.config.shared.appOrigin)
    for (const [name, value] of bob.browser.cookies) moved.cookies.set(name, value)
    expect((await moved.request('POST', '/api/auth/sign-out', { body: {} })).status).toBe(200)
    const left = await f.db.pool.query(`SELECT 1 FROM session s JOIN "user" u ON u.id = s."userId" WHERE u.profile = 'bob'`)
    expect(left.rowCount).toBe(0)
  })

  it('the two passkey options routes answer a session of it as signed out: no credential ids', async () => {
    const bob = await enrol(f.app, f.db.pool, f.config, 'bob')
    const credential = (await f.db.pool.query<{ id: string }>(
      `SELECT p."credentialID" AS id FROM passkey p JOIN "user" u ON u.id = p."userId" WHERE u.profile = 'bob'`,
    )).rows[0]?.id as string
    expect(credential).toBeTruthy()
    const get = (app: ReturnType<typeof appFor>, path: string, cookie: string | null) =>
      app.request(`${f.config.shared.appOrigin}/api/auth${path}`, {
        headers: { host: new URL(f.config.shared.appOrigin).host, ...(cookie === null ? {} : { cookie }) },
      })

    // The control: with bob configured, both routes list his credential.
    const configured = appFor(f.config)
    const register = await get(configured, '/passkey/generate-register-options', bob.cookie)
    expect(register.status).toBe(200)
    expect(await register.text()).toContain(credential)
    const authenticate = await get(configured, '/passkey/generate-authenticate-options', bob.cookie)
    expect(authenticate.status).toBe(200)
    expect(await authenticate.text()).toContain(credential)

    // Removed: the same status as with no cookie, and no credential id.
    const removed = appFor(withoutBob())
    for (const path of ['/passkey/generate-register-options', '/passkey/generate-authenticate-options']) {
      const signedOut = await get(removed, path, null)
      const answer = await get(removed, path, bob.cookie)
      expect(answer.status).toBe(signedOut.status)
      const text = await answer.text()
      expect(text).not.toContain(credential)
      expect(text).not.toContain('allowCredentials')
      // A challenge cookie at most; no session cookie is set or cleared.
      expect(answer.headers.getSetCookie().every((line) => !line.includes('session_token'))).toBe(true)
    }
  })

  it('with it removed, a setup link of another profile still enrols through the options routes', async () => {
    const browser = new Browser(appFor(withoutBob()), f.config.shared.appOrigin)
    const token = await createSetupToken(f.db.pool, 'alice', false)
    const response = await registerPasskey(browser, new Authenticator(), { token })
    expect(response.status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(1)
  })

  it('a fresh sign-in with the old passkey gets no session', async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'bob')
    await f.db.pool.query('DELETE FROM session')
    const browser = new Browser(appFor(withoutBob()), f.config.shared.appOrigin)
    const response = await signInWithPasskey(browser, authenticator)
    expect(response.status).toBe(401)
    expect(browser.sessionCookie()).toBeUndefined()
    expect(await countRows(f, 'session')).toBe(0)
    // Even if a cookie were made, no owner route would take it.
    expect(await authFor(withoutBob()).getSession(request(browser.cookieHeader()))).toBeNull()
  })

  it('a setup link cannot be made for it, though its row is still in the table', async () => {
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => void errors.push(parts.join(' ')))
    vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const code = await setupLinkCommand({ config: withoutBob().shared, pool: f.db.pool, log: quiet }, ['bob'])
      expect(code).toBe(1)
    } finally {
      vi.restoreAllMocks()
    }
    expect(errors.join('\n')).toMatch(/no profile named "bob"/)
    expect(await f.db.pool.query(`SELECT 1 FROM profiles WHERE name = 'bob'`)).toHaveProperty('rowCount', 1)
    expect(await unusedTokens(f, 'bob')).toBe(0)
  })

  it('an outstanding setup link is dead', async () => {
    const token = await createSetupToken(f.db.pool, 'bob', false)
    const response = await registerPasskey(new Browser(appFor(withoutBob()), f.config.shared.appOrigin), new Authenticator(), { token })
    expect(response.status).toBe(401)
    expect(await passkeysOf(f, 'bob')).toBe(0)
    expect(await unusedTokens(f, 'bob')).toBe(1)
  })

  it('a signed-in session of it cannot add a passkey', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'bob')
    const moved = new Browser(appFor(withoutBob()), f.config.shared.appOrigin)
    for (const [name, value] of browser.cookies) moved.cookies.set(name, value)
    const response = await registerPasskey(moved, new Authenticator())
    expect(response.status).toBe(401)
    expect(await passkeysOf(f, 'bob')).toBe(1)
  })

  it('migrate deletes its sessions and unused setup links, keeps its passkeys, and leaves other profiles alone', async () => {
    await enrol(f.app, f.db.pool, f.config, 'bob')
    await enrol(f.app, f.db.pool, f.config, 'alice')
    await createSetupToken(f.db.pool, 'bob', true)
    await createSetupToken(f.db.pool, 'alice', true)
    try {
      await syncProfiles(f.db.pool, withoutBob().shared.profiles)
      const sessions = await f.db.pool.query('SELECT u.profile FROM session s JOIN "user" u ON u.id = s."userId"')
      expect(sessions.rows.map((row) => row.profile)).toEqual(['alice'])
      expect(await unusedTokens(f, 'bob')).toBe(0)
      expect(await unusedTokens(f, 'alice')).toBe(1)
      // The used link of bob's enrolment is history and stays.
      expect((await f.db.pool.query(`SELECT 1 FROM setup_tokens WHERE profile = 'bob'`)).rowCount).toBe(1)
      expect(await passkeysOf(f, 'bob')).toBe(1)
    } finally {
      await syncProfiles(f.db.pool, f.config.shared.profiles)
    }
  })

  it('put back in the configuration, it can sign in again with its passkey', async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'bob')
    await syncProfiles(f.db.pool, withoutBob().shared.profiles)
    expect(await countRows(f, 'session')).toBe(0)
    expect((await signInWithPasskey(new Browser(appFor(withoutBob()), f.config.shared.appOrigin), authenticator)).status).toBe(401)

    await syncProfiles(f.db.pool, f.config.shared.profiles)
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    expect((await signInWithPasskey(browser, authenticator)).status).toBe(200)
    expect((await authFor(f.config).getSession(request(browser.cookieHeader())))?.profile).toBe('bob')
  })
})
