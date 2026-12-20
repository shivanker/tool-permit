// Connections and rules through the API.

import { randomBytes, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { catalogueKind, shippedRules } from '../../src/core/catalogue.ts'
import { ConnectError } from '../../src/core/types.ts'
import type { Connection, ConnectionList, Rule, RuleList } from '../../src/decide/api-types.ts'
import { MAX_CONNECTIONS } from '../../src/decide/routes/connections.ts'
import { MAX_RULES } from '../../src/decide/routes/rules.ts'
import { grant, makeAgent, makeConnection } from '../core/fixtures.ts'
import { keyKindOf, makeApiConnection } from '../helpers/api-connection.ts'
import { json, makeHeldCall, policyVersion, sessionIdOf, snapshot, uniqueName, useApiFixture } from './fixture.ts'

const f = useApiFixture()

const alice = () => f.alice.browser
const catalogueUrl = () => catalogueKind('gmail', f.config.shared)?.url

async function listConnections(browser = alice()): Promise<Connection[]> {
  return (await json<ConnectionList>(await browser.request('GET', '/api/connections'))).connections
}

describe('creating a connection', () => {
  it('uses the catalogue\'s url, and a url in the body is an unknown field', async () => {
    const name = uniqueName('gmail')
    const withUrl = await alice().request('POST', '/api/connections', { body: { kind: 'gmail', name, url: 'https://evil.example/mcp' } })
    expect(withUrl.status).toBe(400)
    expect((await json(withUrl)).code).toBe('invalid_body')

    const response = await alice().request('POST', '/api/connections', { body: { kind: 'gmail', name } })
    expect(response.status).toBe(200)
    const created = await json<Connection>(response)
    expect(created).toEqual({
      id: expect.any(String),
      name,
      kind: 'gmail',
      auth: 'oauth',
      url: catalogueUrl(),
      status: 'new',
      account: null,
      tools: [],
      toolChanges: [],
      createdAt: expect.any(String),
    })
    const row = await f.db.pool.query('SELECT url, status FROM connections WHERE id = $1', [created.id])
    expect(row.rows[0]).toEqual({ url: catalogueUrl(), status: 'new' })
  })

  it('refuses a kind that is not in the catalogue, a bad name and a taken name', async () => {
    const unknown = await alice().request('POST', '/api/connections', { body: { kind: 'outlook', name: uniqueName('mail') } })
    expect(unknown.status).toBe(400)
    expect((await json(unknown)).code).toBe('unknown_kind')
    for (const name of ['has_underscore', 'Upper', '']) {
      expect((await alice().request('POST', '/api/connections', { body: { kind: 'gmail', name } })).status).toBe(400)
    }
    const name = uniqueName('gmail')
    await alice().request('POST', '/api/connections', { body: { kind: 'gmail', name } })
    const again = await alice().request('POST', '/api/connections', { body: { kind: 'gmail', name } })
    expect(again.status).toBe(409)
    expect((await json(again)).code).toBe('duplicate_name')
  })

  it(`a profile has at most ${MAX_CONNECTIONS} connections`, async () => {
    // Bob's, so the other tests in this file keep room in alice's.
    const count = await f.db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM connections WHERE profile = 'bob'`)
    for (let i = count.rows[0]?.n ?? 0; i < MAX_CONNECTIONS; i++) {
      expect((await f.bob.browser.request('POST', '/api/connections', { body: { kind: 'gmail', name: uniqueName('g') } })).status).toBe(200)
    }
    const response = await f.bob.browser.request('POST', '/api/connections', { body: { kind: 'gmail', name: uniqueName('g') } })
    expect(response.status).toBe(409)
    expect((await json(response)).code).toBe('too_many_connections')
  })
})

describe('guarantee 39: a new connection of a kind with a key has the rules that ship with it', () => {
  const rulesOf = async (connectionId: string) =>
    (await json<RuleList>(await alice().request('GET', '/api/rules'))).rules.filter((rule) => rule.connectionId === connectionId)

  it.each(['github', 'vercel', 'cloudflare', 'aws'] as const)('%s: for all agents, with deny and a note, and the owner can change and delete them', async (kind) => {
    const name = uniqueName(kind)
    const before = await policyVersion(f, 'alice')
    const response = await alice().request('POST', '/api/connections', { body: { kind, name } })
    expect(response.status).toBe(200)
    const created = await json<Connection>(response)
    expect(created).toMatchObject({ name, kind, auth: 'key', url: keyKindOf(kind).url, status: 'new', account: null, tools: [] })
    expect(await policyVersion(f, 'alice')).toBe(before + 1)

    const shipped = shippedRules(kind)
    expect(shipped.length).toBeGreaterThan(0)
    const rules = await rulesOf(created.id)
    expect(rules).toEqual(shipped.map((rule) => ({ id: expect.any(String), agentId: null, connectionId: created.id, ...rule })))

    // They are ordinary rows.
    const [first, second] = rules as [Rule, Rule]
    const body = { action: 'ask', match: { path: '/changed' }, note: 'Mine now.' }
    expect(await json(await alice().request('PUT', `/api/rules/${first.id}`, { body }))).toEqual({ ...first, ...body })
    expect((await alice().request('DELETE', `/api/rules/${second.id}`, { body: {} })).status).toBe(200)
    expect(await rulesOf(created.id)).toEqual([{ ...first, ...body }, ...rules.slice(2)])
    await alice().request('DELETE', `/api/connections/${created.id}`, { body: {} })
    expect(await rulesOf(created.id)).toEqual([])
  })

  it('a gmail connection has none', async () => {
    const created = await json<Connection>(await alice().request('POST', '/api/connections', { body: { kind: 'gmail', name: uniqueName('gmail') } }))
    expect(await rulesOf(created.id)).toEqual([])
  })

  it('without room for them there is no connection either', async () => {
    const full = await makeApiConnection(f.db.pool, 'alice', uniqueName('github'), 'github')
    await f.db.pool.query(
      `INSERT INTO rules (profile, connection_id, tool, match, action)
       SELECT 'alice', $1, 'request', '{"method":"GET"}', 'deny' FROM generate_series(1, $2 - (SELECT count(*)::int FROM rules WHERE profile = 'alice'))`,
      [full.id, MAX_RULES],
    )
    const before = await snapshot(f)
    const response = await alice().request('POST', '/api/connections', { body: { kind: 'github', name: uniqueName('github') } })
    expect(response.status).toBe(409)
    expect((await json(response)).code).toBe('too_many_rules')
    expect(await snapshot(f)).toEqual(before)
    await alice().request('DELETE', `/api/connections/${full.id}`, { body: {} })
  })
})

describe('the list', () => {
  it('shows the catalogue tools in the cached list, the rule for all agents, and unacknowledged tool changes', async () => {
    const connection = await makeConnection(f.db.pool, f.deps, 'alice', uniqueName('gmail'))
    const agentId = await makeAgent(f.db.pool, 'alice', uniqueName('agent'))
    const find = async () => (await listConnections()).find((item) => item.id === connection.id) as Connection

    let shown = await find()
    expect(shown.status).toBe('connected')
    expect(shown.account).toBe('owner@example.com')
    expect(shown.tools).toEqual([{ name: 'send_message', exposedAs: `${shown.name}__send_message`, action: 'ask' }])

    // A rule for one agent does not change what "all agents" shows; one for all agents does.
    await alice().request('PUT', '/api/rules', { body: { agentId, connectionId: connection.id, tool: 'send_message', match: null, action: 'allow', note: null } })
    expect((await find()).tools[0]?.action).toBe('ask')
    await alice().request('PUT', '/api/rules', { body: { agentId: null, connectionId: connection.id, tool: null, match: null, action: 'deny', note: null } })
    expect((await find()).tools[0]?.action).toBe('deny')

    // A tool the tool server lists that is not in the catalogue is not shown.
    await f.db.pool.query(`UPDATE connections SET tools = tools || $2::jsonb WHERE id = $1`, [
      connection.id,
      JSON.stringify([{ name: 'reply_message', hash: 'ab'.repeat(32), definition: {} }]),
    ])
    expect((await find()).tools.map((tool) => tool.name)).toEqual(['send_message'])

    // Tool changes.
    await f.db.pool.query(
      `INSERT INTO tool_changes (profile, connection_id, tool, old_hash, new_hash) VALUES
         ('alice', $1, 'send_message', $2, $3), ('alice', $1, 'reply_message', NULL, $3), ('alice', $1, 'old_tool', $2, NULL)`,
      [connection.id, randomBytes(32), randomBytes(32)],
    )
    shown = await find()
    expect(shown.toolChanges.map((change) => [change.tool, change.kind])).toEqual([
      ['send_message', 'changed'],
      ['reply_message', 'added'],
      ['old_tool', 'removed'],
    ])
    const ack = await alice().request('POST', `/api/connections/${connection.id}/tool-changes/acknowledge`, { body: {} })
    expect(ack.status).toBe(200)
    expect((await find()).toolChanges).toEqual([])
    const stored = await f.db.pool.query('SELECT count(*)::int AS n FROM tool_changes WHERE connection_id = $1 AND acknowledged_at IS NOT NULL', [
      connection.id,
    ])
    expect(stored.rows[0].n).toBe(3)
  })
})

describe('signing in at the tool server', () => {
  it('connect passes this session\'s id to the executor and answers with the authorization url', async () => {
    const connection = await makeConnection(f.db.pool, f.deps, 'alice', uniqueName('gmail'))
    const response = await alice().request('POST', `/api/connections/${connection.id}/connect`, { body: {} })
    expect(response.status).toBe(200)
    expect(await json(response)).toEqual({ authorizationUrl: `https://accounts.example.test/authorize?state=${connection.id}` })
    expect(f.executor.startConnects.at(-1)).toEqual({ profile: 'alice', connectionId: connection.id, sessionId: await sessionIdOf(f, f.alice) })
  })

  it('finish passes this session\'s id and the query to the executor', async () => {
    const response = await alice().request('POST', '/api/oauth/finish', { body: { query: '?state=abc&code=xyz&connection=c1' } })
    expect(response.status).toBe(200)
    expect(await json(response)).toEqual({ connectionId: 'c1' })
    expect(f.executor.finishConnects.at(-1)).toEqual({
      profile: 'alice',
      sessionId: await sessionIdOf(f, f.alice),
      query: 'state=abc&code=xyz&connection=c1',
    })
  })

  it('maps each ConnectError code to its answer', async () => {
    const connection = await makeConnection(f.db.pool, f.deps, 'alice', uniqueName('gmail'))
    const expected: Record<ConnectError['code'], number> = {
      not_configured: 409,
      no_such_connection: 404,
      no_such_flow: 400,
      other_account: 409,
      provider_refused: 400,
      wrong_kind: 409,
      invalid_key: 400,
      failed: 400,
    }
    for (const [code, status] of Object.entries(expected) as [ConnectError['code'], number][]) {
      for (const [method, path, body] of [
        ['POST', `/api/connections/${connection.id}/connect`, {}],
        ['POST', '/api/oauth/finish', { query: 'state=s&code=c' }],
        ['POST', `/api/connections/${connection.id}/refresh-tools`, {}],
      ] as const) {
        f.executor.connectError = new ConnectError(code, `the message of ${code} with token ya29.secret`)
        const response = await alice().request(method, path, { body })
        expect({ path, code, status: response.status }).toEqual({ path, code, status })
        const answer = await json(response)
        expect(answer.code).toBe(code)
        // The answer has the code, never the error's own message.
        expect(JSON.stringify(answer)).not.toContain('ya29')
      }
    }
  })

  it('another error from the executor is a plain 500 with nothing of the error in the answer', async () => {
    const connection = await makeConnection(f.db.pool, f.deps, 'alice', uniqueName('gmail'))
    f.executor.connectError = new TypeError('database password is hunter2') as unknown as ConnectError
    const response = await alice().request('POST', `/api/connections/${connection.id}/connect`, { body: {} })
    expect(response.status).toBe(500)
    expect(await json(response)).toEqual({ error: 'internal error' })
    expect(f.logLines.join('\n')).not.toContain('hunter2')
    expect(f.logLines.some((line) => line.includes('"api_error"') && line.includes('"TypeError"'))).toBe(true)
  })

  it('refresh-tools calls the executor and answers with the connection', async () => {
    const connection = await makeConnection(f.db.pool, f.deps, 'alice', uniqueName('gmail'))
    const response = await alice().request('POST', `/api/connections/${connection.id}/refresh-tools`, { body: {} })
    expect(response.status).toBe(200)
    expect((await json<Connection>(response)).id).toBe(connection.id)
    expect(f.executor.refreshes.at(-1)).toEqual({ profile: 'alice', connectionId: connection.id })
  })
})

describe('deleting a connection', () => {
  it('calls forget, removes the row, its grants and its rules, and its calls keep their snapshots', async () => {
    const { call, agentId, connectionId } = await makeHeldCall(f, 'alice')
    await alice().request('PUT', '/api/rules', { body: { agentId: null, connectionId, tool: 'send_message', match: null, action: 'allow', note: null } })
    await f.db.pool.query(`INSERT INTO tool_changes (profile, connection_id, tool, old_hash, new_hash) VALUES ('alice', $1, 't', NULL, $2)`, [
      connectionId,
      randomBytes(32),
    ])
    const before = await policyVersion(f, 'alice')

    const response = await alice().request('DELETE', `/api/connections/${connectionId}`, { body: {} })
    expect(response.status).toBe(200)
    expect(f.executor.forgets.at(-1)).toEqual({ profile: 'alice', connectionId })
    expect(await policyVersion(f, 'alice')).toBe(before + 1)

    const left = await f.db.pool.query(
      `SELECT (SELECT count(*) FROM connections WHERE id = $1)::int AS connections,
              (SELECT count(*) FROM grants WHERE connection_id = $1)::int AS grants,
              (SELECT count(*) FROM rules WHERE connection_id = $1)::int AS rules,
              (SELECT count(*) FROM tool_changes WHERE connection_id = $1)::int AS changes`,
      [connectionId],
    )
    expect(left.rows[0]).toEqual({ connections: 0, grants: 0, rules: 0, changes: 0 })
    const kept = await f.db.pool.query('SELECT connection_id, connection_name, agent_id FROM calls WHERE id = $1', [call.id])
    expect(kept.rows[0]).toEqual({ connection_id: null, connection_name: call.connectionName, agent_id: agentId })
    expect((await alice().request('GET', `/api/calls/${call.id}`)).status).toBe(200)
  })

  it('a made-up id is 404 and forget is not called', async () => {
    const forgets = f.executor.forgets.length
    expect((await alice().request('DELETE', `/api/connections/${randomUUID()}`, { body: {} })).status).toBe(404)
    expect(f.executor.forgets.length).toBe(forgets)
  })

  it('creating and deleting a connection each bump the policy version', async () => {
    const before = await policyVersion(f, 'alice')
    const created = await json<Connection>(await alice().request('POST', '/api/connections', { body: { kind: 'gmail', name: uniqueName('g') } }))
    expect(await policyVersion(f, 'alice')).toBe(before + 1)
    await alice().request('DELETE', `/api/connections/${created.id}`, { body: {} })
    expect(await policyVersion(f, 'alice')).toBe(before + 2)
  })
})

describe('rules', () => {
  const put = (body: object) => alice().request('PUT', '/api/rules', { body: { match: null, note: null, ...body } })

  it('PUT makes a rule, a second PUT for the same combination changes its action, and DELETE removes it', async () => {
    const connection = await makeConnection(f.db.pool, f.deps, 'alice', uniqueName('gmail'))
    const agentId = await makeAgent(f.db.pool, 'alice', uniqueName('agent'))
    const body = { agentId, connectionId: connection.id, tool: 'send_message', action: 'allow' }
    const first = await json<Rule>(await put(body))
    expect(first).toEqual({ id: expect.any(String), match: null, note: null, ...body })
    const second = await json<Rule>(await put({ ...body, action: 'deny' }))
    expect(second).toEqual({ ...first, action: 'deny' })

    const all = (await json<RuleList>(await alice().request('GET', '/api/rules'))).rules
    expect(all.filter((rule) => rule.id === first.id)).toEqual([second])

    expect((await alice().request('DELETE', `/api/rules/${first.id}`, { body: {} })).status).toBe(200)
    expect((await alice().request('DELETE', `/api/rules/${first.id}`, { body: {} })).status).toBe(404)
    expect((await json<RuleList>(await alice().request('GET', '/api/rules'))).rules.some((rule) => rule.id === first.id)).toBe(false)
  })

  it('null fields mean any: a rule for everything is allowed', async () => {
    const rule = await json<Rule>(await put({ agentId: null, connectionId: null, tool: null, action: 'ask' }))
    expect(rule.action).toBe('ask')
  })

  it('refuses a tool without a connection, a tool not in the catalogue, and ids that are not the profile\'s, changing nothing', async () => {
    const connection = await makeConnection(f.db.pool, f.deps, 'alice', uniqueName('gmail'))
    const before = await snapshot(f)
    const version = await policyVersion(f, 'alice')
    const cases: [object, string][] = [
      [{ agentId: null, connectionId: null, tool: 'send_message', action: 'allow' }, 'tool_needs_connection'],
      [{ agentId: null, connectionId: connection.id, tool: 'reply_message', action: 'allow' }, 'unknown_tool'],
      [{ agentId: randomUUID(), connectionId: null, tool: null, action: 'allow' }, 'unknown_agent'],
      [{ agentId: 'not-a-uuid', connectionId: null, tool: null, action: 'allow' }, 'unknown_agent'],
      [{ agentId: null, connectionId: randomUUID(), tool: null, action: 'allow' }, 'unknown_connection'],
    ]
    for (const [body, code] of cases) {
      const response = await put(body)
      expect({ code, status: response.status }).toEqual({ code, status: 400 })
      expect((await json(response)).code).toBe(code)
    }
    // A missing field, a bad action and an extra field are bad bodies.
    for (const body of [
      { connectionId: null, tool: null, action: 'allow' },
      { agentId: null, connectionId: null, tool: null, action: 'maybe' },
      { agentId: null, connectionId: null, tool: null, action: 'allow', profile: 'bob' },
    ]) {
      expect((await put(body)).status).toBe(400)
    }
    expect(await snapshot(f)).toEqual(before)
    expect(await policyVersion(f, 'alice')).toBe(version)
  })

  it('each change bumps the policy version', async () => {
    const connection = await makeConnection(f.db.pool, f.deps, 'alice', uniqueName('gmail'))
    const agentId = await makeAgent(f.db.pool, 'alice', uniqueName('agent'))
    await grant(f.db.pool, 'alice', agentId, connection.id)
    const before = await policyVersion(f, 'alice')
    const rule = await json<Rule>(await put({ agentId, connectionId: connection.id, tool: null, action: 'allow' }))
    expect(await policyVersion(f, 'alice')).toBe(before + 1)
    await put({ agentId, connectionId: connection.id, tool: null, action: 'deny' })
    expect(await policyVersion(f, 'alice')).toBe(before + 2)
    await alice().request('DELETE', `/api/rules/${rule.id}`, { body: {} })
    expect(await policyVersion(f, 'alice')).toBe(before + 3)
  })
})
