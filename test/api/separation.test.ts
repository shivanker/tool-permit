// Guarantee 14: one profile's session cannot see or change another
// profile's calls, agents, connections, rules, tool changes or push
// subscriptions, and a push goes only to the call's profile. Two owners,
// alice (A) and bob (B), each with a real session.

import { randomBytes } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { AgentList, CallList, ConnectionList, CreatedAgent, Rule, RuleList } from '../../src/decide/api-types.ts'
import { SEND_ARGS } from '../core/fixtures.ts'
import { type HeldCall, OPEN_ROUTES, apiRoutes, fakeSubscription, json, makeHeldCall, sameSession, snapshot, uniqueName, useApiFixture } from './fixture.ts'

const f = useApiFixture()

interface AliceWorld {
  held: HeldCall
  agentId: string
  ruleId: string
  toolChangeId: string
  subscription: ReturnType<typeof fakeSubscription>
}
let a: AliceWorld

beforeAll(async () => {
  // Alice's things: a held call (with its agent and connection), an agent
  // made through the API, a rule, a tool change and a push subscription.
  const held = await makeHeldCall(f, 'alice')
  const created = await json<CreatedAgent>(await f.alice.browser.request('POST', '/api/agents', { body: { name: uniqueName('a-agent') } }))
  f.secrets.push(created.key)
  const rule = await json<Rule>(
    await f.alice.browser.request('PUT', '/api/rules', {
      body: { agentId: held.agentId, connectionId: held.connectionId, tool: 'send_message', match: null, action: 'ask', note: null },
    }),
  )
  const change = await f.db.pool.query<{ id: string }>(
    `INSERT INTO tool_changes (profile, connection_id, tool, old_hash, new_hash) VALUES ('alice', $1, 'send_message', $2, $3) RETURNING id`,
    [held.connectionId, randomBytes(32), randomBytes(32)],
  )
  const subscription = fakeSubscription()
  f.secrets.push(subscription.endpoint)
  expect((await f.alice.browser.request('POST', '/api/push/subscriptions', { body: subscription })).status).toBe(200)
  a = { held, agentId: created.agent.id, ruleId: rule.id, toolChangeId: (change.rows[0] as { id: string }).id, subscription }
})

/** A valid body for each route, so that only the id can make it fail. */
function bodyFor(method: string, path: string): unknown {
  if (method === 'GET') return undefined
  const bodies: Record<string, unknown> = {
    'POST /api/calls/:id/approve': { bindingHash: a.held.call.bindingHash.toString('hex') },
    'POST /api/calls/:id/deny': { reason: 'b says no' },
    'POST /api/calls/:id/confirm': { confirmationId: '00000000-0000-4000-8000-000000000000', choice: 'ALLOW_ONCE' },
    'PUT /api/agents/:id/grants': { connectionIds: [] },
    'PUT /api/connections/:id/key': { token: 'a-token-of-bobs' },
    'PUT /api/rules/:id': { match: null, action: 'allow', note: null },
  }
  return bodies[`${method} ${path}`] ?? {}
}

/** Alice's id for a route's `:id`, by the route's path. */
function aliceIdFor(path: string): string {
  if (path.startsWith('/api/calls/:id')) return a.held.call.id
  if (path.startsWith('/api/agents/:id')) return a.agentId
  if (path.startsWith('/api/connections/:id')) return a.held.connectionId
  if (path.startsWith('/api/rules/:id')) return a.ruleId
  throw new Error(`no id of alice's for ${path}: add the route to this test`)
}

describe('guarantee 14: profiles are kept apart', () => {
  it('for every route that takes an id, bob gets 404 for alice\'s id, exactly as for a made-up id, and nothing changes', async () => {
    const routes = apiRoutes(f.app).filter((route) => route.path.includes(':id') && !OPEN_ROUTES.has(`${route.method} ${route.path}`))
    expect(routes.length).toBeGreaterThanOrEqual(12)
    const before = await snapshot(f)
    for (const route of routes) {
      const body = bodyFor(route.method, route.path)
      const theirs = await f.bob.browser.request(route.method, route.path.replace(':id', aliceIdFor(route.path)), { body })
      const madeUp = await f.bob.browser.request(route.method, route.path.replace(':id', '00000000-0000-4000-8000-000000000000'), { body })
      const label = `${route.method} ${route.path}`
      expect({ label, status: theirs.status }).toEqual({ label, status: 404 })
      expect(await theirs.json()).toEqual(await madeUp.json())
    }
    expect(await snapshot(f)).toEqual(before)
    expect(f.executor.runCalls).toEqual([])
    expect(f.executor.startConnects).toEqual([])
    expect(f.executor.setKeys).toEqual([])
    expect(f.executor.refreshes).toEqual([])
    expect(f.executor.forgets).toEqual([])
    // Alice's tool change is still waiting for her.
    const change = await f.db.pool.query('SELECT acknowledged_at FROM tool_changes WHERE id = $1', [a.toolChangeId])
    expect(change.rows[0].acknowledged_at).toBeNull()
  })

  it('bob\'s lists show nothing of alice\'s', async () => {
    const bob = f.bob.browser
    const open = await json<CallList>(await bob.request('GET', '/api/calls', { query: { view: 'open' } }))
    const history = await json<CallList>(await bob.request('GET', '/api/calls', { query: { view: 'history' } }))
    const agents = await json<AgentList>(await bob.request('GET', '/api/agents'))
    const connections = await json<ConnectionList>(await bob.request('GET', '/api/connections'))
    const rules = await json<RuleList>(await bob.request('GET', '/api/rules'))
    expect(open.calls).toEqual([])
    expect(history.calls).toEqual([])
    expect(agents.agents.filter((agent) => agent.id === a.agentId || agent.id === a.held.agentId)).toEqual([])
    expect(connections.connections.filter((connection) => connection.id === a.held.connectionId)).toEqual([])
    expect(rules.rules).toEqual([])
    // Alice's call as a history cursor gives bob nothing either.
    const cursor = await json<CallList>(await bob.request('GET', '/api/calls', { query: { view: 'history', before: a.held.call.id } }))
    expect(cursor.calls).toEqual([])
    for (const answer of [open, history, agents, connections, rules]) {
      expect(JSON.stringify(answer)).not.toContain(SEND_ARGS.subject)
    }
    expect((await json(await bob.request('GET', '/api/me'))).profile).toBe('bob')
  })

  it('bob cannot grant alice\'s connection to his own agent', async () => {
    const mine = await json<CreatedAgent>(await f.bob.browser.request('POST', '/api/agents', { body: { name: uniqueName('b-agent') } }))
    f.secrets.push(mine.key)
    const before = await snapshot(f)
    const response = await f.bob.browser.request('PUT', `/api/agents/${mine.agent.id}/grants`, { body: { connectionIds: [a.held.connectionId] } })
    expect(response.status).toBe(400)
    expect((await json(response)).code).toBe('unknown_connection')
    expect(await snapshot(f)).toEqual(before)
  })

  it('bob cannot make a rule for alice\'s agent or alice\'s connection', async () => {
    const before = await snapshot(f)
    const forAgent = await f.bob.browser.request('PUT', '/api/rules', { body: { agentId: a.agentId, connectionId: null, tool: null, match: null, action: 'allow', note: null } })
    expect(forAgent.status).toBe(400)
    expect((await json(forAgent)).code).toBe('unknown_agent')
    const forConnection = await f.bob.browser.request('PUT', '/api/rules', {
      body: { agentId: null, connectionId: a.held.connectionId, tool: 'send_message', match: null, action: 'allow', note: null },
    })
    expect(forConnection.status).toBe(400)
    expect((await json(forConnection)).code).toBe('unknown_connection')
    expect(await snapshot(f)).toEqual(before)
  })

  it('bob cannot take over or remove alice\'s push endpoint', async () => {
    const before = await snapshot(f)
    const takeover = { endpoint: a.subscription.endpoint, keys: fakeSubscription().keys }
    const response = await f.bob.browser.request('POST', '/api/push/subscriptions', { body: takeover })
    expect(response.status).toBe(409)
    expect((await json(response)).code).toBe('endpoint_taken')
    // Unsubscribing an endpoint that is not his changes nothing.
    expect((await f.bob.browser.request('DELETE', '/api/push/subscriptions', { body: { endpoint: a.subscription.endpoint } })).status).toBe(200)
    expect(await snapshot(f)).toEqual(before)
    const row = await f.db.pool.query('SELECT profile, p256dh, auth FROM push_subscriptions WHERE endpoint = $1', [a.subscription.endpoint])
    expect(row.rows).toEqual([{ profile: 'alice', p256dh: a.subscription.keys.p256dh, auth: a.subscription.keys.auth }])
  })

  it('a push for alice\'s call goes only to alice\'s devices', async () => {
    const bobs = fakeSubscription()
    f.secrets.push(bobs.endpoint)
    expect((await f.bob.browser.request('POST', '/api/push/subscriptions', { body: bobs })).status).toBe(200)
    const alicesSecond = fakeSubscription()
    f.secrets.push(alicesSecond.endpoint)
    expect((await f.alice.browser.request('POST', '/api/push/subscriptions', { body: alicesSecond })).status).toBe(200)

    const received = f.push.received.length
    await f.notifier.notify('alice', a.held.call)
    const endpoints = f.push.received.slice(received).map((push) => push.endpoint)
    expect(endpoints.sort()).toEqual([a.subscription.endpoint, alicesSecond.endpoint].sort())

    // Announcing alice's call for bob's profile sends nothing to anyone.
    const after = f.push.received.length
    await f.notifier.notify('bob', a.held.call)
    expect(f.push.received.length).toBe(after)
  })

  it('bob\'s push test reaches only bob\'s devices', async () => {
    const received = f.push.received.length
    const answer = await json<{ sent: number }>(
      await sameSession(f.bob, f.pushApp, f.config.shared.appOrigin).request('POST', '/api/push/test', { body: {} }),
    )
    const endpoints = f.push.received.slice(received).map((push) => push.endpoint)
    const bobs = await f.db.pool.query<{ endpoint: string }>(`SELECT endpoint FROM push_subscriptions WHERE profile = 'bob'`)
    expect(endpoints.sort()).toEqual(bobs.rows.map((row) => row.endpoint).sort())
    expect(answer.sent).toBe(bobs.rows.length)
    expect(endpoints).not.toContain(a.subscription.endpoint)
  })
})
