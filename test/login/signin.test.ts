// Sign-in and sign-out with a passkey. Guarantee 15 and the session half of 13.

import { describe, expect, it } from 'vitest'
import { Authenticator, Browser, enrol, signIn, signInWithPasskey } from '../helpers/login.ts'
import { countRows, sessionProfile, useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

describe('sign-in', () => {
  it('works with the enrolled passkey', async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const browser = await signIn(f.app, f.config, authenticator)
    expect(await sessionProfile(f, browser.cookieHeader())).toBe('alice')
  })

  it('a passkey of profile A never gives a session of profile B', async () => {
    const alice = await enrol(f.app, f.db.pool, f.config, 'alice')
    const bob = await enrol(f.app, f.db.pool, f.config, 'bob')
    expect(await sessionProfile(f, (await signIn(f.app, f.config, alice.authenticator)).cookieHeader())).toBe('alice')
    expect(await sessionProfile(f, (await signIn(f.app, f.config, bob.authenticator)).cookieHeader())).toBe('bob')

  })

  it('a passkey that was never enrolled gets no session', async () => {
    await enrol(f.app, f.db.pool, f.config, 'alice')
    const stranger = new Authenticator()
    // Give the stranger a credential for the same RP ID, which the server never stored.
    stranger.create(f.config.shared.appOrigin, {
      challenge: 'AAAA',
      rp: { id: 'localhost', name: 'x' },
      user: { id: 'AAAA', name: 'x', displayName: 'x' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    })
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    const response = await signInWithPasskey(browser, stranger)
    expect(response.status).toBe(401)
    expect(browser.sessionCookie()).toBeUndefined()
  })

  it('a sign-in answer can be used once', async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    const options = await browser.request('GET', '/api/auth/passkey/generate-authenticate-options')
    const response = authenticator.get(f.config.shared.appOrigin, await options.json())
    const challengeCookie = browser.cookieHeader()
    expect((await browser.request('POST', '/api/auth/passkey/verify-authentication', { body: { response } })).status).toBe(200)

    // Replay the same answer with the same challenge cookie in another browser.
    const replay = new Browser(f.app, f.config.shared.appOrigin)
    const again = await replay.request('POST', '/api/auth/passkey/verify-authentication', {
      body: { response },
      headers: { cookie: challengeCookie },
    })
    expect(again.status).toBe(400)
    expect(replay.sessionCookie()).toBeUndefined()
  })

  it('sign-out ends the session', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const cookie = browser.cookieHeader()
    expect(await countRows(f, 'session')).toBe(1)
    const response = await browser.request('POST', '/api/auth/sign-out', { body: {} })
    expect(response.status).toBe(200)
    expect(browser.sessionCookie()).toBeUndefined()
    expect(await countRows(f, 'session')).toBe(0)
    // The old cookie, sent again, is no session.
    expect(await sessionProfile(f, cookie)).toBeNull()
  })

  it('sign-out from another origin is refused', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const response = await browser.request('POST', '/api/auth/sign-out', { body: {}, origin: 'http://evil.localhost:7400' })
    expect(response.status).toBe(403)
    expect(await sessionProfile(f, browser.cookieHeader())).toBe('alice')
  })
})
