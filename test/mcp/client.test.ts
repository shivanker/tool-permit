// Real MCP clients against the real endpoint: the SDK's own client, over real
// HTTP on 127.0.0.1, through createApp. Once on revision 2026-07-28 and once
// as an older client that starts with `initialize`. This is the proof that
// clients like Claude Code and Codex can talk to the endpoint.

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../src/create-app.ts'
import { createLogger } from '../../src/core/log.ts'
import type { Executor } from '../../src/core/types.ts'
import { testConfig } from '../helpers/config.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { SEND_ARGS, grant, makeConnection, makeProfiles, setRule } from '../core/fixtures.ts'
import { type KeyedAgent, fakeRunner, makeKeyedAgent, startHttp, succeeded } from './helpers.ts'

let db: TestDatabase
let http: { url: string; close: () => Promise<void> }
let agent: KeyedAgent
let runs: string[]

beforeAll(async () => {
  db = await createTestDatabase()
  // One origin for both: host routing is off, as in development, so the
  // client can reach 127.0.0.1 on a random port.
  const config = testConfig(db.url, { APP_ORIGIN: 'http://localhost:7400', MCP_ORIGIN: 'http://localhost:7400', HOLD_SECONDS: '2' })
  const deps = { config: config.shared, pool: db.pool, log: createLogger(() => {}) }
  await makeProfiles(db.pool)
  agent = await makeKeyedAgent(db.pool, 'alice', 'claude')
  const connection = await makeConnection(db.pool, deps, 'alice', 'gmail')
  await grant(db.pool, 'alice', agent.id, connection.id)
  // Allow, so the call runs at once and returns the result.
  await setRule(db.pool, 'alice', { agentId: agent.id, connectionId: connection.id, tool: 'send_message', action: 'allow' })

  const runner = fakeRunner(deps, succeeded('Message sent.'))
  runs = runner.runs
  const notYet = async (): Promise<never> => {
    throw new Error('not in this test')
  }
  const executor: Executor = { run: runner.run, startConnect: notYet, finishConnect: notYet, setKey: notYet, refreshTools: notYet, forget: notYet }
  const app = createApp({ config, pool: db.pool, log: createLogger(() => {}), executor })
  http = await startHttp(app)
})

afterAll(async () => {
  await http.close()
  await db.drop()
})

/** A fetch that records what the client sent, so the test can say which protocol was spoken. */
function recordingFetch(seen: Array<{ method: string; rpc: string | null; version: string | null; status: number }>) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const response = await fetch(input, init)
    let rpc: string | null = null
    if (typeof init?.body === 'string') {
      try {
        rpc = (JSON.parse(init.body) as { method?: string }).method ?? null
      } catch {
        rpc = null
      }
    }
    const headers = new Headers(init?.headers)
    seen.push({ method: init?.method ?? 'GET', rpc, version: headers.get('mcp-protocol-version'), status: response.status })
    return response
  }
}

async function connect(mode: 'modern' | 'legacy', seen: Parameters<typeof recordingFetch>[0]) {
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    mode === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {},
  )
  const transport = new StreamableHTTPClientTransport(new URL(`${http.url}/mcp/alice`), {
    requestInit: { headers: { authorization: `Bearer ${agent.key}` } },
    fetch: recordingFetch(seen),
  })
  await client.connect(transport)
  return client
}

describe('a real MCP client', () => {
  it('on revision 2026-07-28 lists the tools and calls one', async () => {
    const seen: Parameters<typeof recordingFetch>[0] = []
    const client = await connect('modern', seen)
    expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')

    const listed = await client.listTools()
    expect(listed.tools.map((tool) => tool.name)).toEqual(['gmail__send_message', 'check_call'])
    expect(listed.tools.every((tool) => tool.outputSchema === undefined)).toBe(true)

    const before = runs.length
    const result = await client.callTool({ name: 'gmail__send_message', arguments: SEND_ARGS })
    expect(result.isError).not.toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: 'Message sent.' }])
    expect(result.structuredContent).toEqual({ id: 'msg-1' })
    expect(runs.length).toBe(before + 1)
    // What a program reads instead of the prose.
    expect(result._meta?.['tool-permit/call']).toEqual({ id: runs.at(-1), status: 'succeeded' })

    // Nothing of the 2025 handshake was sent, and every request named the revision.
    expect(seen.some((entry) => entry.rpc === 'initialize')).toBe(false)
    expect(seen.filter((entry) => entry.method === 'POST').every((entry) => entry.version === '2026-07-28')).toBe(true)
    await client.close()
  })

  it('on an older revision starts with initialize, lists the tools and calls one, statelessly', async () => {
    const seen: Parameters<typeof recordingFetch>[0] = []
    const client = await connect('legacy', seen)
    const version = client.getNegotiatedProtocolVersion()
    expect(['2025-06-18', '2025-11-25']).toContain(version)
    expect(seen[0]?.rpc).toBe('initialize')

    const listed = await client.listTools()
    expect(listed.tools.map((tool) => tool.name)).toEqual(['gmail__send_message', 'check_call'])

    const result = await client.callTool({ name: 'gmail__send_message', arguments: SEND_ARGS })
    expect(result.isError).not.toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: 'Message sent.' }])
    expect(result._meta?.['tool-permit/call']).toEqual({ id: runs.at(-1), status: 'succeeded' })
    await client.close()
  })
})
