// Setup links: guarantee 15, "a setup token works once, and using one kills
// the profile's other tokens". See docs/design.md, "Owner login".

import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MAX_PASSKEYS } from '../../src/decide/auth.ts'
import { createSetupToken } from '../../src/decide/setup.ts'
import { Authenticator, Browser, enrol, registerPasskey } from '../helpers/login.ts'
import { countRows, passkeysOf, sessionProfile, unusedTokens, useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

const newBrowser = () => new Browser(f.app, f.config.shared.appOrigin)
const link = (profile: string, recover = false) => createSetupToken(f.db.pool, profile, recover)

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
    // verification may succeed. This is the check under the lock, in the
    // transaction, and not the one when the options were made.
    const token = await link('alice')
    const first = newBrowser()
    const second = newBrowser()
    const firstAuthenticator = new Authenticator()
    const secondAuthenticator = new Authenticator()
    const firstOptions = await first.request('GET', '/api/auth/passkey/generate-register-options', { query: { context: token } })
    const secondOptions = await second.request('GET', '/api/auth/passkey/generate-register-options', { query: { context: token } })
    expect(firstOptions.status).toBe(200)
    expect(secondOptions.status).toBe(200)
    const origin = f.config.shared.appOrigin
    const firstResponse = firstAuthenticator.create(origin, await firstOptions.json())
    const secondResponse = secondAuthenticator.create(origin, await secondOptions.json())

    // At the same time, on two connections.
    const results = await Promise.all([
      first.request('POST', '/api/auth/passkey/verify-registration', { body: { response: firstResponse, createSession: true } }),
      second.request('POST', '/api/auth/passkey/verify-registration', { body: { response: secondResponse, createSession: true } }),
    ])
    expect(results.map((result) => result.status).sort()).toEqual([200, 401])
    const refusal = results.find((result) => result.status === 401)!
    expect(await refusal.json()).toMatchObject({ message: 'not allowed' })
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
    const options = await browser.request('GET', '/api/auth/passkey/generate-register-options', { query: { context: token } })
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

  it(`a fifth passkey is refused (at most ${MAX_PASSKEYS})`, async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    for (let n = 2; n <= MAX_PASSKEYS; n++) {
      expect((await registerPasskey(browser, new Authenticator())).status).toBe(200)
    }
    expect(await passkeysOf(f, 'alice')).toBe(MAX_PASSKEYS)
    const response = await registerPasskey(browser, new Authenticator())
    expect(response.status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(MAX_PASSKEYS)
  })

  it('a session that is no longer fresh cannot add a passkey', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    await f.db.pool.query(`UPDATE session SET "createdAt" = clock_timestamp() - interval '11 minutes'`)
    const response = await registerPasskey(browser, new Authenticator())
    expect(response.status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(1)
  })

  it('a recovery link works for an enrolled profile, and an ordinary one does not', async () => {
    await enrol(f.app, f.db.pool, f.config, 'alice')

    const ordinary = await link('alice')
    expect((await registerPasskey(newBrowser(), new Authenticator(), { token: ordinary })).status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(1)

    const recovery = await link('alice', true)
    const browser = newBrowser()
    expect((await registerPasskey(browser, new Authenticator(), { token: recovery })).status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(2)
    expect(await sessionProfile(f, browser.cookieHeader())).toBe('alice')
    // The recovery used every unused link of the profile, the ordinary one too.
    expect(await unusedTokens(f, 'alice')).toBe(0)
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

  it('a link of one profile cannot register a passkey while signed in as another', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const bobToken = await link('bob')
    // Signed in, Better Auth registers for the session's user and ignores the
    // token; the passkey goes to alice, never to bob.
    expect((await registerPasskey(browser, new Authenticator(), { token: bobToken })).status).toBe(200)
    expect(await passkeysOf(f, 'bob')).toBe(0)
    expect(await unusedTokens(f, 'bob')).toBe(1)
  })
})
