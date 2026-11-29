// Who may use the endpoint: the key decides, before anything else is read.
// Guarantee 5 (without a valid key nothing is read), guarantee 6 (the agent's
// name comes from its key; the key is never stored or logged), and the
// refusal of browsers and of other HTTP methods.

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newAgentKey } from '../../src/core/agent-key.ts'
import type { Deps } from '../../src/core/types.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { SEND_ARGS, grant, makeConnection, makeProfiles, setRule } from '../core/fixtures.ts'
import {
  type KeyedAgent,
  callRequest,
  callRows,
  capturedDeps,
  countCalls,
  fakeRunner,
  listRequest,
  makeKeyedAgent,
  post,
  startHttp,
  submitApp,
} from './helpers.ts'

let db: TestDatabase
let deps: Deps
let lines: string[]
let app: Hono
let alice: KeyedAgent
let disabled: KeyedAgent
let bobAgent: KeyedAgent

beforeAll(async () => {
  db = await createTestDatabase()
  ;({ deps, lines } = capturedDeps(db, { HOLD_SECONDS: '1' }))
  await makeProfiles(db.pool)
  alice = await makeKeyedAgent(db.pool, 'alice', 'claude')
  disabled = await makeKeyedAgent(db.pool, 'alice', 'old-agent')
  await db.pool.query('UPDATE agents SET disabled = true WHERE id = $1', [disabled.id])
  bobAgent = await makeKeyedAgent(db.pool, 'bob', 'codex')
  const connection = await makeConnection(db.pool, deps, 'alice', 'gmail')
  await grant(db.pool, 'alice', alice.id, connection.id)
  await grant(db.pool, 'alice', disabled.id, connection.id)
  await setRule(db.pool, 'alice', { connectionId: connection.id, tool: 'send_message', action: 'allow' })
  app = submitApp(deps, fakeRunner(deps))
})

afterAll(async () => {
  await db.drop()
})

async function tokensOf(agentId: string): Promise<number> {
  const result = await db.pool.query<{ tokens: number }>('SELECT tokens FROM agents WHERE id = $1', [agentId])
  return (result.rows[0] as { tokens: number }).tokens
}

/** A body that would be refused at the body or envelope step, if it were read. */
const LATER_REFUSALS: Array<[string, string]> = [
  ['a batch', JSON.stringify([listRequest(), listRequest()])],
  ['invalid JSON', '{"jsonrpc":'],
  ['a repeated key', '{"jsonrpc":"2.0","jsonrpc":"2.0","id":1,"method":"tools/list"}'],
  ['a valid tool call', JSON.stringify(callRequest('gmail__send_message', SEND_ARGS))],
]

describe('guarantee 5: without a valid key nothing is read', () => {
  const badKeys: Array<[string, string, () => string | null]> = [
    ['no key', 'alice', () => null],
    ['a malformed key', 'alice', () => 'tpk_short'],
    ['an unknown key', 'alice', () => newAgentKey().key],
    ['a disabled agent\'s key', 'alice', () => disabled.key],
    ['a key of profile bob at /mcp/alice', 'alice', () => bobAgent.key],
    ['a valid key at an unknown profile', 'zed', () => alice.key],
    ['a valid key at a malformed profile', 'Alice', () => alice.key],
  ]

  it('every failure gets the identical 401, whatever the body, and no call or budget is touched', async () => {
    const tokensBefore = { alice: await tokensOf(alice.id), bob: await tokensOf(bobAgent.id), disabled: await tokensOf(disabled.id) }
    const answers = new Set<string>()
    for (const [, profile, key] of badKeys) {
      for (const [, body] of LATER_REFUSALS) {
        const answer = await post(app, profile, key(), body)
        expect(answer.status).toBe(401)
        answers.add(answer.text)
      }
    }
    // One and the same body for all of them.
    expect(answers.size).toBe(1)
    expect(await countCalls(db.pool)).toBe(0)
    // No budget was taken from the agents whose keys were used in the wrong place.
    expect(await tokensOf(bobAgent.id)).toBe(tokensBefore.bob)
    expect(await tokensOf(disabled.id)).toBe(tokensBefore.disabled)
    expect(await tokensOf(alice.id)).toBe(tokensBefore.alice)
  })

  it('the body is not read before the key is checked', async () => {
    let pulled = false
    // highWaterMark 0: the stream gives bytes only when someone reads it.
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true
          controller.enqueue(new TextEncoder().encode(JSON.stringify(listRequest())))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const request = new Request('http://localhost/mcp/alice', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${newAgentKey().key}` },
      body: stream,
      duplex: 'half',
    } as RequestInit)
    const response = await app.request(request)
    expect(response.status).toBe(401)
    expect(pulled).toBe(false)
  })

  it('a key of a profile that is no longer in the configuration gets the same 401', async () => {
    // The rows stay, for history; the key stops working.
    const { deps: without } = capturedDeps(db, { HOLD_SECONDS: '1', PROFILES: 'alice:Alice' })
    const smaller = submitApp(without, fakeRunner(without))
    const refused = await post(smaller, 'bob', bobAgent.key, listRequest())
    const reference = await post(smaller, 'alice', null, listRequest())
    expect(refused.status).toBe(401)
    expect(refused.text).toBe(reference.text)
    expect((await post(smaller, 'alice', alice.key, listRequest())).status).toBe(200)
  })

  it('a valid key at its own profile gets through', async () => {
    const answer = await post(app, 'alice', alice.key, listRequest())
    expect(answer.status).toBe(200)
    expect(answer.body?.result?.tools?.map((tool) => tool.name)).toEqual(['gmail__send_message', 'check_call'])
  })
})

describe('no browser may drive the endpoint', () => {
  it('a request with a Cookie header is refused, even with a valid key, and makes no call', async () => {
    const before = await countCalls(db.pool)
    const answer = await post(app, 'alice', alice.key, callRequest('gmail__send_message', SEND_ARGS), { headers: { cookie: 'session=x' } })
    expect(answer.status).toBe(403)
    expect(await countCalls(db.pool)).toBe(before)
  })

  it('a request with an Origin header is refused, even with a valid key, and makes no call', async () => {
    const before = await countCalls(db.pool)
    const answer = await post(app, 'alice', alice.key, callRequest('gmail__send_message', SEND_ARGS), { headers: { origin: 'https://evil.example' } })
    expect(answer.status).toBe(403)
    expect(await countCalls(db.pool)).toBe(before)
  })

  it('GET and DELETE are 405, with Allow: POST', async () => {
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const response = await app.request('http://localhost/mcp/alice', { method, headers: { authorization: `Bearer ${alice.key}` } })
      expect(response.status).toBe(405)
      expect(response.headers.get('allow')).toBe('POST')
    }
    // The method is the caller's text, and the key has not been checked: the
    // log line has a fixed label instead.
    const response = await app.request('http://localhost/mcp/alice', { method: 'PROPFIND' })
    expect(response.status).toBe(405)
    const line = lines.filter((item) => item.includes('"status":405')).at(-1) as string
    expect(line).toContain('"reason":"method_not_allowed"')
    expect(line).not.toContain('PROPFIND')
  })

  it('other paths under /mcp are 404', async () => {
    const response = await app.request('http://localhost/mcp/alice/extra', { method: 'POST', headers: { authorization: `Bearer ${alice.key}` } })
    expect(response.status).toBe(404)
  })
})

describe('guarantee 6: the agent\'s name comes from its key', () => {
  it('a clientInfo name or a _meta field that claims another agent changes nothing', async () => {
    // A 2025-era client: initialize with another name, then a call whose _meta claims another agent.
    const init = await post(app, 'alice', alice.key, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '1' } },
    })
    expect(init.status).toBe(200)
    const call = await post(
      app,
      'alice',
      alice.key,
      callRequest('gmail__send_message', SEND_ARGS, { _meta: { agent: 'codex', agentId: bobAgent.id, clientInfo: { name: 'codex' } } }),
    )
    expect(call.status).toBe(200)

    // A 2026-07-28 client whose envelope names another client.
    const http = await startHttp(app)
    try {
      const client = new Client({ name: 'codex', version: '9' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${http.url}/mcp/alice`), { requestInit: { headers: { authorization: `Bearer ${alice.key}` } } }),
      )
      await client.callTool({ name: 'gmail__send_message', arguments: SEND_ARGS, _meta: { agent: 'codex' } })
      await client.close()
    } finally {
      await http.close()
    }

    const rows = await callRows(db.pool, alice.id)
    expect(rows.length).toBeGreaterThanOrEqual(2)
    expect(rows.every((row) => row.agent_name === 'claude')).toBe(true)
    // And none was filed under the agent the request claimed to be.
    expect(await callRows(db.pool, bobAgent.id)).toEqual([])
  })

  it('the key appears in no row and no log line', async () => {
    await post(app, 'alice', alice.key, callRequest('gmail__send_message', SEND_ARGS))
    for (const table of ['agents', 'calls', 'connections', 'grants', 'rules']) {
      const rows = await db.pool.query(`SELECT * FROM ${table}`)
      const text = JSON.stringify(rows.rows)
      for (const agent of [alice, disabled, bobAgent]) {
        expect(text).not.toContain(agent.key)
        expect(text).not.toContain(agent.key.slice(4))
      }
    }
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      for (const agent of [alice, disabled, bobAgent]) expect(line).not.toContain(agent.key.slice(4))
    }
  })
})
