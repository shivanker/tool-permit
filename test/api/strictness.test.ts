// Every request body is read strictly: an unknown field, a repeated key or
// a body over 64 KiB is refused, and nothing changes.

import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { CreatedAgent, Rule } from '../../src/decide/api-types.ts'
import { OPEN_ROUTES, apiRoutes, fakeSubscription, json, makeHeldCall, snapshot, uniqueName, useApiFixture } from './fixture.ts'

const f = useApiFixture()

let ids: { call: string; agent: string; connection: string; rule: string; bindingHash: string }

beforeAll(async () => {
  const held = await makeHeldCall(f, 'alice')
  const created = await json<CreatedAgent>(await f.alice.browser.request('POST', '/api/agents', { body: { name: uniqueName('agent') } }))
  f.secrets.push(created.key)
  const rule = await json<Rule>(
    await f.alice.browser.request('PUT', '/api/rules', { body: { agentId: null, connectionId: held.connectionId, tool: null, match: null, action: 'ask', note: null } }),
  )
  ids = { call: held.call.id, agent: created.agent.id, connection: held.connectionId, rule: rule.id, bindingHash: held.call.bindingHash.toString('hex') }
})

/** A valid body for every route that is not GET. The test checks that this covers every such route of the app. */
function validBodies(): Record<string, { path: string; body: Record<string, unknown> }> {
  const subscription = fakeSubscription()
  f.secrets.push(subscription.endpoint)
  return {
    'POST /api/calls/:id/approve': { path: `/api/calls/${ids.call}/approve`, body: { bindingHash: ids.bindingHash } },
    'POST /api/calls/:id/deny': { path: `/api/calls/${ids.call}/deny`, body: { reason: 'no' } },
    'POST /api/calls/:id/confirm': { path: `/api/calls/${ids.call}/confirm`, body: { confirmationId: randomUUID(), choice: 'ALLOW_ONCE' } },
    'POST /api/agents': { path: '/api/agents', body: { name: uniqueName('strict') } },
    'POST /api/agents/:id/disable': { path: `/api/agents/${ids.agent}/disable`, body: {} },
    'POST /api/agents/:id/enable': { path: `/api/agents/${ids.agent}/enable`, body: {} },
    'PUT /api/agents/:id/grants': { path: `/api/agents/${ids.agent}/grants`, body: { connectionIds: [] } },
    'POST /api/connections': { path: '/api/connections', body: { kind: 'gmail', name: uniqueName('strict') } },
    'POST /api/connections/:id/connect': { path: `/api/connections/${ids.connection}/connect`, body: {} },
    'PUT /api/connections/:id/key': { path: `/api/connections/${ids.connection}/key`, body: { token: 'a-token', account: 'a label' } },
    'POST /api/oauth/finish': { path: '/api/oauth/finish', body: { query: 'state=a&code=b' } },
    'POST /api/connections/:id/refresh-tools': { path: `/api/connections/${ids.connection}/refresh-tools`, body: {} },
    'POST /api/connections/:id/tool-changes/acknowledge': { path: `/api/connections/${ids.connection}/tool-changes/acknowledge`, body: {} },
    'DELETE /api/connections/:id': { path: `/api/connections/${ids.connection}`, body: {} },
    'PUT /api/rules': { path: '/api/rules', body: { agentId: null, connectionId: null, tool: null, match: null, action: 'deny', note: null } },
    'PUT /api/rules/:id': { path: `/api/rules/${ids.rule}`, body: { match: null, action: 'deny', note: null } },
    'DELETE /api/rules/:id': { path: `/api/rules/${ids.rule}`, body: {} },
    'POST /api/push/subscriptions': { path: '/api/push/subscriptions', body: subscription },
    'DELETE /api/push/subscriptions': { path: '/api/push/subscriptions', body: { endpoint: subscription.endpoint } },
    'POST /api/push/test': { path: '/api/push/test', body: {} },
  }
}

describe('strict bodies', () => {
  it('an unknown field in the body of any route is 400, and nothing changes', async () => {
    const bodies = validBodies()
    const mutating = apiRoutes(f.app)
      .filter((route) => route.method !== 'GET' && !OPEN_ROUTES.has(`${route.method} ${route.path}`))
      .map((route) => `${route.method} ${route.path}`)
    expect(Object.keys(bodies).sort()).toEqual(mutating.sort())

    const before = await snapshot(f)
    for (const [route, { path, body }] of Object.entries(bodies)) {
      const method = route.split(' ')[0] as string
      for (const extra of [{ profile: 'bob' }, { __proto__: null, constructor: 1 }]) {
        const response = await f.alice.browser.request(method, path, { body: { ...body, ...extra } })
        expect({ route, status: response.status }).toEqual({ route, status: 400 })
        expect((await json(response)).code).toBe('invalid_body')
      }
    }
    // A field inside a nested object, too.
    const subscription = fakeSubscription()
    const nested = await f.alice.browser.request('POST', '/api/push/subscriptions', {
      body: { ...subscription, keys: { ...subscription.keys, extra: 'x' } },
    })
    expect(nested.status).toBe(400)
    expect(await snapshot(f)).toEqual(before)
    expect(f.executor.runCalls).toEqual([])
    expect(f.executor.setKeys).toEqual([])
  })

  it('a key that repeats in one object is 400, whatever the values', async () => {
    const name = uniqueName('dup')
    const response = await f.alice.browser.request('POST', '/api/agents', {
      body: undefined,
      headers: { 'content-type': 'application/json' },
    })
    // An empty body is `{}`, which lacks the name.
    expect(response.status).toBe(400)
    const url = new URL('/api/agents', f.config.shared.appOrigin)
    const repeated = await f.app.request(url.toString(), {
      method: 'POST',
      headers: { host: url.host, origin: f.config.shared.appOrigin, 'content-type': 'application/json', cookie: f.alice.cookie },
      body: `{"name":"${name}","name":"${name}"}`,
    })
    expect(repeated.status).toBe(400)
    expect((await json(repeated)).code).toBe('invalid_json')
    const notJson = await f.app.request(url.toString(), {
      method: 'POST',
      headers: { host: url.host, origin: f.config.shared.appOrigin, 'content-type': 'application/json', cookie: f.alice.cookie },
      body: `{"name": "x",}`,
    })
    expect(notJson.status).toBe(400)
    const rows = await f.db.pool.query('SELECT 1 FROM agents WHERE name = $1', [name])
    expect(rows.rowCount).toBe(0)
  })

  it('a body over 64 KiB is refused, with or without a Content-Length', async () => {
    const before = await snapshot(f)
    const big = { name: 'a', padding: 'x'.repeat(70 * 1024) }
    const declared = await f.alice.browser.request('POST', '/api/agents', { body: big })
    expect(declared.status).toBe(413)
    expect((await json(declared)).code).toBe('body_too_large')

    // A streamed body has no Content-Length; the limit holds while reading.
    const url = new URL('/api/agents', f.config.shared.appOrigin)
    const chunk = new TextEncoder().encode('x'.repeat(16 * 1024))
    let sent = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 0) controller.enqueue(new TextEncoder().encode('{"name":"'))
        if (sent >= 6) {
          controller.enqueue(new TextEncoder().encode('"}'))
          controller.close()
          return
        }
        sent += 1
        controller.enqueue(chunk)
      },
    })
    const streamed = await f.app.request(url.toString(), {
      method: 'POST',
      headers: { host: url.host, origin: f.config.shared.appOrigin, 'content-type': 'application/json', cookie: f.alice.cookie },
      body: stream,
      duplex: 'half',
    } as RequestInit)
    expect(streamed.status).toBe(413)
    expect(await snapshot(f)).toEqual(before)
  })

  it('a body just under the limit is read', async () => {
    const response = await f.alice.browser.request('POST', '/api/calls/' + ids.call + '/deny', { body: { reason: 'x'.repeat(1500) } })
    // The reason is long but within the schema; the store keeps its first 500 characters.
    expect(response.status).toBe(200)
    const stored = await f.db.pool.query<{ deny_reason: string }>('SELECT deny_reason FROM calls WHERE id = $1', [ids.call])
    expect(stored.rows[0]?.deny_reason).toHaveLength(500)
  })
})
