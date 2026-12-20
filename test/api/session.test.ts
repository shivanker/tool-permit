// Guarantee 13: every owner route refuses anyone without a session, and an
// agent key is not a session. A request that changes something without the
// app's Origin or without JSON is refused. Also the daily job's secret, and
// /api/me.

import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createApp } from '../../src/create-app.ts'
import { createLogger } from '../../src/core/log.ts'
import { testConfig } from '../helpers/config.ts'
import { signIn } from '../helpers/login.ts'
import { OPEN_ROUTES, apiRoutes, json, snapshot, uniqueName, useApiFixture } from './fixture.ts'

const f = useApiFixture()

const SESSION_ROUTES = [
  'GET /api/me',
  'GET /api/calls',
  'GET /api/calls/:id',
  'POST /api/calls/:id/approve',
  'POST /api/calls/:id/deny',
  'POST /api/calls/:id/confirm',
  'GET /api/agents',
  'POST /api/agents',
  'POST /api/agents/:id/disable',
  'POST /api/agents/:id/enable',
  'PUT /api/agents/:id/grants',
  'GET /api/connections',
  'POST /api/connections',
  'POST /api/connections/:id/connect',
  'PUT /api/connections/:id/key',
  'POST /api/oauth/finish',
  'POST /api/connections/:id/refresh-tools',
  'POST /api/connections/:id/tool-changes/acknowledge',
  'DELETE /api/connections/:id',
  'GET /api/rules',
  'PUT /api/rules',
  'PUT /api/rules/:id',
  'DELETE /api/rules/:id',
  'POST /api/push/subscriptions',
  'DELETE /api/push/subscriptions',
  'POST /api/push/test',
]

/** Every route that needs a session, read from the app itself, so that a new route is tested without being listed here. */
function sessionRoutes() {
  const routes = apiRoutes(f.app).filter((route) => !OPEN_ROUTES.has(`${route.method} ${route.path}`))
  // The list is read from the app; this only checks that it was read right.
  // A new route makes this fail: add it here and to RouteErrorCodes in
  // src/decide/api-types.ts. The tests below then cover it on their own.
  expect(routes.map((route) => `${route.method} ${route.path}`).sort()).toEqual([...SESSION_ROUTES].sort())
  return routes
}

function request(method: string, path: string, headers: Record<string, string>) {
  const url = new URL(path.replaceAll(':id', randomUUID()), f.config.shared.appOrigin)
  const mutating = method !== 'GET'
  return f.app.request(url.toString(), {
    method,
    headers: {
      host: url.host,
      ...(mutating ? { origin: f.config.shared.appOrigin, 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(mutating ? { body: '{}' } : {}),
  })
}

describe('guarantee 13: no session, no access', () => {
  it('every route except health, auth and cron answers 401 without a session, with a garbage cookie, with an agent key and after sign-out', async () => {
    // An agent key, made through the API.
    const created = await f.alice.browser.request('POST', '/api/agents', { body: { name: uniqueName('keyholder') } })
    expect(created.status).toBe(200)
    const { key } = await json<{ key: string }>(created)
    f.secrets.push(key)

    // A session that signed out: sign in again in a new browser, then sign out there.
    const leaving = await signIn(f.app, f.config, f.alice.authenticator)
    const signedOutCookie = leaving.cookieHeader()
    expect((await leaving.request('POST', '/api/auth/sign-out', { body: {} })).status).toBe(200)
    expect(signedOutCookie).not.toBe('')

    const before = await snapshot(f)
    const credentials: Record<string, Record<string, string>> = {
      none: {},
      garbageCookie: { cookie: 'tool-permit.session_token=garbage.garbage' },
      agentKey: { authorization: `Bearer ${key}` },
      signedOut: { cookie: signedOutCookie },
    }
    for (const route of sessionRoutes()) {
      for (const [name, headers] of Object.entries(credentials)) {
        const response = await request(route.method, route.path, headers)
        expect({ route: `${route.method} ${route.path}`, name, status: response.status }).toEqual({
          route: `${route.method} ${route.path}`,
          name,
          status: 401,
        })
        expect(await json(response)).toEqual({ error: 'signed out', code: 'signed_out' })
      }
    }
    expect(await snapshot(f)).toEqual(before)
    expect(f.executor.runCalls).toEqual([])
  })

  it('an unknown path under /api is 401 without a session and 404 with one', async () => {
    expect((await request('GET', '/api/no-such-route', {})).status).toBe(401)
    expect((await f.alice.browser.request('GET', '/api/no-such-route')).status).toBe(404)
  })

  it('health needs no session and touches no database', async () => {
    const response = await request('GET', '/api/health', {})
    expect(response.status).toBe(200)
    expect(await json(response)).toEqual({ ok: true })
  })
})

describe('guarantee 13: a change must come from the app, as JSON', () => {
  const mutating = () => sessionRoutes().filter((route) => route.method !== 'GET')

  it('every mutating route refuses a request without Origin, with another Origin, or with a form or text content type, and nothing changes', async () => {
    const before = await snapshot(f)
    const cookie = f.alice.cookie
    const cases: Record<string, Record<string, string>> = {
      noOrigin: { origin: '' },
      otherOrigin: { origin: 'https://evil.example' },
      nullOrigin: { origin: 'null' },
      form: { 'content-type': 'application/x-www-form-urlencoded' },
      multipart: { 'content-type': 'multipart/form-data; boundary=x' },
      text: { 'content-type': 'text/plain' },
      noContentType: { 'content-type': '' },
    }
    for (const route of mutating()) {
      for (const [name, headers] of Object.entries(cases)) {
        const all: Record<string, string> = { cookie, ...headers }
        // An empty value stands for "header not sent".
        for (const [header, value] of Object.entries(all)) if (value === '') delete all[header]
        const url = new URL(route.path.replaceAll(':id', randomUUID()), f.config.shared.appOrigin)
        const response = await f.app.request(url.toString(), {
          method: route.method,
          headers: {
            host: url.host,
            ...(headers.origin === undefined ? { origin: f.config.shared.appOrigin } : {}),
            ...(headers['content-type'] === undefined ? { 'content-type': 'application/json' } : {}),
            ...all,
          },
          body: name === 'form' ? 'name=evil' : '{"name":"evil"}',
        })
        expect({ route: `${route.method} ${route.path}`, name, status: response.status }).toEqual({
          route: `${route.method} ${route.path}`,
          name,
          status: 403,
        })
      }
    }
    expect(await snapshot(f)).toEqual(before)
  })

  it('the same request with the app\'s Origin and JSON goes through', async () => {
    const response = await f.alice.browser.request('POST', '/api/agents', { body: { name: uniqueName('allowed') } })
    expect(response.status).toBe(200)
    f.secrets.push((await json<{ key: string }>(response)).key)
  })

  it('JSON with a charset parameter is JSON', async () => {
    const response = await f.alice.browser.request('POST', '/api/agents', {
      body: { name: uniqueName('charset') },
      headers: { 'content-type': 'application/json; charset=utf-8' },
    })
    expect(response.status).toBe(200)
    f.secrets.push((await json<{ key: string }>(response)).key)
  })
})

describe('the daily job', () => {
  const cron = (headers: Record<string, string>, app = f.app) =>
    app.request(`${f.config.shared.appOrigin}/api/cron/daily`, { headers: { host: new URL(f.config.shared.appOrigin).host, ...headers } })

  it('needs its secret', async () => {
    expect((await cron({})).status).toBe(401)
    expect((await cron({ authorization: 'Bearer wrong-secret-of-some-length' })).status).toBe(401)
    expect((await cron({ authorization: `Bearer ${f.config.shared.cronSecret}x` })).status).toBe(401)
    expect((await cron({ authorization: `${f.config.shared.cronSecret}` })).status).toBe(401)
  })

  it('does not accept a session instead of the secret', async () => {
    const response = await cron({ cookie: f.alice.cookie })
    expect(response.status).toBe(401)
  })

  it('with the secret, prunes and answers with the counts', async () => {
    const response = await cron({ authorization: `Bearer ${f.config.shared.cronSecret}` })
    expect(response.status).toBe(200)
    expect(await json(response)).toEqual({
      expired: expect.any(Number),
      runnerStopped: expect.any(Number),
      unknown: expect.any(Number),
      results: expect.any(Number),
      arguments: expect.any(Number),
      oauthFlows: expect.any(Number),
      setupTokens: expect.any(Number),
      login: { verifications: expect.any(Number), sessions: expect.any(Number), setupTickets: expect.any(Number), rateLimits: expect.any(Number) },
    })
  })

  it('does not exist when no secret is configured', async () => {
    const config = testConfig(f.db.url, { CRON_SECRET: undefined })
    const app = createApp({ config, pool: f.db.pool, log: createLogger(() => {}), executor: f.executor })
    expect((await cron({}, app)).status).toBe(404)
    expect((await cron({ authorization: 'Bearer ' }, app)).status).toBe(404)
  })
})

describe('GET /api/me', () => {
  it('shows the signed-in profile, its passkeys and the deployment\'s keys', async () => {
    const response = await f.alice.browser.request('GET', '/api/me')
    expect(response.status).toBe(200)
    expect(await json(response)).toEqual({
      profile: 'alice',
      displayName: 'Alice',
      passkeys: 1,
      vapidPublicKey: f.config.shared.vapid?.publicKey,
      mcpOrigin: f.config.shared.mcpOrigin,
      passkeyLimit: 4,
      sessionFresh: true,
    })
    const bob = await json(await f.bob.browser.request('GET', '/api/me'))
    expect(bob.profile).toBe('bob')
  })

  it('says when the session is too old to add a passkey', async () => {
    const browser = await signIn(f.app, f.config, f.alice.authenticator)
    const token = decodeURIComponent(browser.sessionCookie() ?? '').split('.')[0]
    await f.db.pool.query(`UPDATE session SET "createdAt" = clock_timestamp() - interval '11 minutes' WHERE token = $1`, [token])
    const me = await json(await browser.request('GET', '/api/me'))
    expect(me.sessionFresh).toBe(false)
  })
})
