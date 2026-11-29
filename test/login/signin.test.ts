// Sign-in and sign-out with a passkey. Guarantee 15 and the session half of 13.

import { describe, expect, it, vi } from 'vitest'
import { createLogger } from '../../src/core/log.ts'
import { buildAuth } from '../../src/decide/auth.ts'
import { createSetupToken } from '../../src/decide/setup.ts'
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

  it('sign-out that cannot delete the session answers 500 and keeps the cookie, so the browser can try again', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const cookie = browser.cookieHeader()
    await f.db.pool.query(`
      CREATE FUNCTION refuse_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'no deletes in this test'; END $$;
      CREATE TRIGGER refuse_session_delete BEFORE DELETE ON session FOR EACH ROW EXECUTE FUNCTION refuse_session_delete();`)
    try {
      const response = await browser.request('POST', '/api/auth/sign-out', { body: {} })
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ error: 'sign-out failed' })
      // Better Auth's cookie-clearing headers are not passed on.
      expect(response.headers.getSetCookie()).toEqual([])
      expect(browser.sessionCookie()).toBeDefined()
      expect(await sessionProfile(f, cookie)).toBe('alice')
    } finally {
      await f.db.pool.query('DROP TRIGGER refuse_session_delete ON session; DROP FUNCTION refuse_session_delete()')
    }
    // Once the database works again, the same request signs out.
    expect((await browser.request('POST', '/api/auth/sign-out', { body: {} })).status).toBe(200)
    expect(browser.sessionCookie()).toBeUndefined()
    expect(await sessionProfile(f, cookie)).toBeNull()
  })

  it('sign-out without a session answers as Better Auth does', async () => {
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    expect((await browser.request('POST', '/api/auth/sign-out', { body: {} })).status).toBe(200)
  })

  it('sign-out from another origin is refused', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const response = await browser.request('POST', '/api/auth/sign-out', { body: {}, origin: 'http://evil.localhost:7400' })
    expect(response.status).toBe(403)
    expect(await sessionProfile(f, browser.cookieHeader())).toBe('alice')
  })
})

describe('the sign-in route before and around Better Auth', () => {
  const verifyUrl = () => new URL('/api/auth/passkey/verify-authentication', f.config.shared.appOrigin).toString()
  const postRaw = (browser: Browser, body: string, headers: Record<string, string> = {}) =>
    f.app.request(verifyUrl(), {
      method: 'POST',
      headers: {
        host: new URL(f.config.shared.appOrigin).host,
        origin: f.config.shared.appOrigin,
        'content-type': 'application/json',
        'x-forwarded-for': browser.ip,
        ...headers,
      },
      body,
    })

  it('a body that cannot be read, or has no credential id, is counted by the rate limit', async () => {
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    const statuses: number[] = []
    for (const body of ['{not json', '{}', '{"response": {}}', '{"response": {"id": ""}}', '[]']) {
      for (let i = 0; i < 2; i++) statuses.push((await postRaw(browser, body)).status)
    }
    expect(statuses).not.toContain(429)
    // The passkey routes allow 10 a minute per client: the 11th is refused.
    expect((await postRaw(browser, '{not json')).status).toBe(429)
  })

  it('a body that Better Auth reads but we do not (a repeated key) gets no session, even if Better Auth signs in', async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    await f.db.pool.query('DELETE FROM session')
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    const options = await browser.request('GET', '/api/auth/passkey/generate-authenticate-options')
    const response = JSON.stringify(authenticator.get(f.config.shared.appOrigin, await options.json()))
    const answer = await postRaw(browser, `{"response": ${response}, "response": ${response}}`, { cookie: browser.cookieHeader() })
    expect(answer.status).toBe(401)
    expect(answer.headers.getSetCookie()).toEqual([])
    expect(await countRows(f, 'session')).toBe(0)
  })

  it('an answer of Better Auth other than a checked 200 loses its Set-Cookie headers', async () => {
    const { auth, library } = buildAuth({ config: f.config.shared, pool: f.db.pool, log: createLogger(() => {}) })
    const real = library.handler
    for (const status of [400, 401, 429, 500]) {
      // Better Auth today sets no cookie on these; if a release did, it must not reach the browser.
      const spy = vi.spyOn(library, 'handler').mockImplementation(async (request: Request) => {
        await real(request)
        return new Response('{}', { status, headers: { 'set-cookie': 'tool-permit.session_token=planted; Path=/' } })
      })
      try {
        const answer = await auth.routes.request(verifyUrl(), {
          method: 'POST',
          headers: { origin: f.config.shared.appOrigin, 'content-type': 'application/json' },
          body: '{"response": {"id": "abc"}}',
        })
        expect(answer.status).toBe(status)
        expect(answer.headers.getSetCookie()).toEqual([])
      } finally {
        spy.mockRestore()
      }
    }
  })
})

describe('the body limits of the login routes count the bytes that arrive', () => {
  const host = () => new URL(f.config.shared.appOrigin).host

  it('a body over 64 KiB is refused even when Content-Length says less', async () => {
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    const body = JSON.stringify({ response: { id: 'x'.repeat(70 * 1024) } })
    const answer = await f.app.request(new URL('/api/auth/passkey/verify-authentication', f.config.shared.appOrigin).toString(), {
      method: 'POST',
      headers: { host: host(), origin: f.config.shared.appOrigin, 'content-type': 'application/json', 'x-forwarded-for': browser.ip, 'content-length': '20' },
      body,
    })
    expect(answer.status).toBe(413)
  })

  it('a body over 64 KiB without a Content-Length is refused', async () => {
    const chunk = new TextEncoder().encode(' '.repeat(16 * 1024))
    let sent = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 5) controller.enqueue(chunk)
        else controller.close()
      },
    })
    const answer = await f.app.request(
      new Request(new URL('/api/auth/passkey/verify-authentication', f.config.shared.appOrigin).toString(), {
        method: 'POST',
        headers: { host: host(), origin: f.config.shared.appOrigin, 'content-type': 'application/json' },
        body: stream,
        duplex: 'half',
      } as RequestInit),
    )
    expect(answer.status).toBe(413)
  })

  it('POST /setup/start: a body over 1 KiB is refused even when Content-Length says less', async () => {
    const token = await createSetupToken(f.db.pool, 'alice', false)
    // A good token, padded with whitespace that strict JSON allows.
    const body = `${JSON.stringify({ token })}${' '.repeat(2048)}`
    const answer = await f.app.request(new URL('/api/auth/setup/start', f.config.shared.appOrigin).toString(), {
      method: 'POST',
      headers: { host: host(), origin: f.config.shared.appOrigin, 'content-type': 'application/json', 'content-length': '64' },
      body,
    })
    expect(answer.status).toBe(401)
    expect(answer.headers.getSetCookie()).toEqual([])
    expect((await f.db.pool.query('SELECT 1 FROM setup_tickets')).rowCount).toBe(0)
  })
})
