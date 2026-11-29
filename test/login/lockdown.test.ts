// Only the allow-listed login routes exist. Guarantee 15, "no other sign-in
// route exists; no request creates a user".

import { describe, expect, it } from 'vitest'
import { createLogger } from '../../src/core/log.ts'
import { ALLOWED_ROUTES, buildAuth } from '../../src/decide/auth.ts'
import { createSetupToken } from '../../src/decide/setup.ts'
import { Authenticator, Browser, enrol, registerPasskey, ticketFor } from '../helpers/login.ts'
import { countRows, useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

/**
 * The routes under /api/auth that answer, written out here and not taken
 * from the code: a route added to the code's list fails this file until the
 * list here (and docs/design.md) is changed too. `POST /setup/start` is ours;
 * the others are Better Auth's.
 */
const EXPECTED_ROUTES = [
  'POST /setup/start',
  'GET /passkey/generate-register-options',
  'POST /passkey/verify-registration',
  'GET /passkey/generate-authenticate-options',
  'POST /passkey/verify-authentication',
  'GET /passkey/list-user-passkeys',
  'GET /get-session',
  'POST /sign-out',
]

/** Every endpoint Better Auth registered for our configuration, as "METHOD /path" for each method it takes. */
function registeredEndpoints(): { path: string; methods: string[] }[] {
  const { library } = buildAuth({ config: f.config.shared, pool: f.db.pool, log: createLogger(() => {}) })
  return Object.values(library.api as Record<string, { path?: string; options?: { method?: string | string[] } }>)
    .filter((endpoint) => typeof endpoint.path === 'string')
    .map((endpoint) => {
      const method = endpoint.options?.method ?? '*'
      return { path: endpoint.path as string, methods: Array.isArray(method) ? method : [method] }
    })
}

/** A body that would be enough for most of Better Auth's endpoints to do something, if they were reachable. */
const PLAUSIBLE_BODY = {
  email: 'mallory@example.com',
  password: 'correct horse battery staple',
  name: 'Mallory',
  provider: 'google',
  newEmail: 'mallory@example.com',
  profile: 'alice',
  callbackURL: '/',
}

describe('lockdown', () => {
  it('the allow-list in the code is exactly the expected one', () => {
    expect([...ALLOWED_ROUTES].sort()).toEqual([...EXPECTED_ROUTES].sort())
  })

  it('Better Auth registered more endpoints than we allow, and the expected list names only real ones', () => {
    const endpoints = registeredEndpoints()
    const registered = new Set(endpoints.flatMap(({ path, methods }) => methods.map((method) => `${method} ${path}`)))
    for (const route of EXPECTED_ROUTES) if (route !== 'POST /setup/start') expect(registered).toContain(route)
    // Ours is not Better Auth's, so nothing of Better Auth's can answer in its place.
    expect(registered).not.toContain('POST /setup/start')
    // If this fails, Better Auth changed and the list below is worth a look.
    expect(endpoints.length).toBeGreaterThan(EXPECTED_ROUTES.length)
  })

  it('every expected route answers, with something other than 404', async () => {
    for (const route of EXPECTED_ROUTES) {
      const [method, path] = route.split(' ') as [string, string]
      const browser = new Browser(f.app, f.config.shared.appOrigin)
      const response = await browser.request(method, `/api/auth${path}`, method === 'POST' ? { body: {} } : {})
      expect(response.status, route).not.toBe(404)
    }
  })

  it('every endpoint outside the allow-list answers 404, for GET and POST, signed in or not', async () => {
    const { browser: signedIn } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const signedOut = new Browser(f.app, f.config.shared.appOrigin)
    const allowed = new Set(EXPECTED_ROUTES)
    const checked: string[] = []
    for (const { path } of registeredEndpoints()) {
      for (const method of ['GET', 'POST']) {
        if (allowed.has(`${method} ${path}`)) continue
        for (const browser of [signedIn, signedOut]) {
          const response = await browser.request(method, `/api/auth${path}`, method === 'POST' ? { body: PLAUSIBLE_BODY } : {})
          expect(response.status, `${method} ${path}`).toBe(404)
        }
        checked.push(`${method} ${path}`)
      }
    }
    expect(checked.length).toBeGreaterThan(20)
    expect(await countRows(f, 'user')).toBe(2)
    expect(await countRows(f, 'account')).toBe(0)
  })

  it('the sign-up and other account routes answer 404 by name', async () => {
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    for (const path of ['sign-up/email', 'sign-in/email', 'sign-in/social', 'update-user', 'delete-user', 'change-email', 'change-password', 'list-sessions', 'revoke-sessions', 'passkey/delete-passkey', 'passkey/update-passkey']) {
      for (const method of ['GET', 'POST']) {
        const response = await browser.request(method, `/api/auth/${path}`, method === 'POST' ? { body: PLAUSIBLE_BODY } : {})
        expect(response.status, `${method} ${path}`).toBe(404)
      }
    }
    expect(await countRows(f, 'user')).toBe(2)
  })

  it('an allowed path with another method, or spelled another way, answers 404', async () => {
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    const tries: [string, string][] = [
      ['POST', '/api/auth/get-session'],
      ['HEAD', '/api/auth/get-session'],
      ['OPTIONS', '/api/auth/get-session'],
      ['PUT', '/api/auth/sign-out'],
      ['GET', '/api/auth/sign-out'],
      ['DELETE', '/api/auth/sign-out'],
      ['GET', '/api/auth/get-session/'],
      ['GET', '/api/auth//get-session'],
      ['GET', '/api/auth/GET-SESSION'],
      ['GET', '/api/auth/get%2Dsession'],
      ['GET', '/api/auth/passkey%2Fgenerate-authenticate-options'],
      ['GET', '/api/auth/passkey/../get-session/x'],
      ['GET', '/api/auth'],
      ['GET', '/api/auth/'],
      ['GET', '/api/auth/ok'],
      ['GET', '/api/auth/error'],
    ]
    for (const [method, path] of tries) {
      const response = await browser.request(method, path)
      expect(response.status, `${method} ${path}`).toBe(404)
    }
  })

  it('no request can create a user: the database hook refuses even Better Auth itself', async () => {
    const { library } = buildAuth({ config: f.config.shared, pool: f.db.pool, log: createLogger(() => {}) })
    const context = await library.$context
    // A profile without a user, so that only the hook stands in the way.
    await f.db.pool.query(`INSERT INTO profiles (name, display_name) VALUES ('carol', 'Carol')`)
    // The internal call that every sign-up path ends in. The hook makes it return null.
    const created = await context.internalAdapter.createUser({ email: 'mallory@example.com', name: 'Mallory', emailVerified: true, profile: 'carol' }, { method: 'email-password' })
    expect(created).toBeNull()
    expect(await countRows(f, 'user')).toBe(2)
  })

  it('a request cannot set the profile of a user', async () => {
    // `profile` is `input: false`. update-user is not reachable anyway; this
    // checks the second layer by calling Better Auth's API directly.
    const { library } = buildAuth({ config: f.config.shared, pool: f.db.pool, log: createLogger(() => {}) })
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    await expect(
      library.api.updateUser({ body: { profile: 'bob' } as never, headers: new Headers({ cookie: browser.cookieHeader() }) }),
    ).rejects.toThrow(/profile is not allowed to be set/)
    const users = await f.db.pool.query('SELECT profile FROM "user" ORDER BY profile')
    expect(users.rows.map((row) => row.profile)).toEqual(['alice', 'bob'])
  })

  it('a POST to an allowed route from another origin is refused', async () => {
    const token = await createSetupToken(f.db.pool, 'alice', false)
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    const ticket = await ticketFor(browser, token)
    const options = await browser.request('GET', '/api/auth/passkey/generate-register-options', { query: { context: ticket } })
    const response = new Authenticator().create(f.config.shared.appOrigin, await options.json())
    const verify = await browser.request('POST', '/api/auth/passkey/verify-registration', {
      body: { response, createSession: true },
      origin: 'http://evil.localhost:7400',
    })
    expect(verify.status).toBe(403)
    expect(await countRows(f, 'passkey')).toBe(0)
    // The control: the same flow from the app's origin works.
    expect((await registerPasskey(new Browser(f.app, f.config.shared.appOrigin), new Authenticator(), { token })).status).toBe(200)
  })

  it('the passkey routes are rate limited per client, in the database', async () => {
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    const statuses: number[] = []
    for (let n = 0; n < 11; n++) {
      statuses.push((await browser.request('GET', '/api/auth/passkey/generate-authenticate-options')).status)
    }
    expect(statuses.slice(0, 10).every((status) => status === 200)).toBe(true)
    expect(statuses[10]).toBe(429)
    // Another client is not affected.
    const other = new Browser(f.app, f.config.shared.appOrigin)
    expect((await other.request('GET', '/api/auth/passkey/generate-authenticate-options')).status).toBe(200)
    const rows = await f.db.pool.query('SELECT count(*)::int AS n FROM "rateLimit"')
    expect(rows.rows[0].n).toBeGreaterThan(0)
  })
  it("a body larger than 64 KiB to one of Better Auth's routes is refused before it reads it", async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    await f.db.pool.query('DELETE FROM session')
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    const options = await browser.request('GET', '/api/auth/passkey/generate-authenticate-options')
    const response = authenticator.get(f.config.shared.appOrigin, await options.json())
    // A good sign-in with padding: the size alone refuses it.
    const big = await browser.request('POST', '/api/auth/passkey/verify-authentication', {
      body: { response: { ...response, padding: 'x'.repeat(65 * 1024) } },
    })
    expect(big.status).toBe(413)
    expect(await countRows(f, 'session')).toBe(0)
    for (const path of ['/api/auth/passkey/verify-registration', '/api/auth/sign-out']) {
      expect((await browser.request('POST', path, { body: { padding: 'x'.repeat(65 * 1024) } })).status).toBe(413)
    }
  })
})
