// Guarantee 22: with the database down, every request is refused and nothing
// is allowed. An error never becomes permission, and an error after a call
// exists never claims that the call did not run.

import { type Server, type Socket, createServer } from 'node:net'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createLogger } from '../../src/core/log.ts'
import type { Deps } from '../../src/core/types.ts'
import type { Pool } from '../../src/db.ts'
import { testConfig } from '../helpers/config.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { SEND_ARGS, grant, makeConnection, makeProfiles, setRule } from '../core/fixtures.ts'
import { type KeyedAgent, callRequest, countCalls, fakeRunner, listRequest, makeKeyedAgent, post, resultText, submitApp } from './helpers.ts'

let db: TestDatabase
let allowAgent: KeyedAgent
let askAgent: KeyedAgent
let allowTool: string
let askTool: string
let silent: Server
let silentPort: number
const sockets = new Set<Socket>()

beforeAll(async () => {
  db = await createTestDatabase()
  const deps = { config: testConfig(db.url).shared, pool: db.pool, log: createLogger(() => {}) }
  await makeProfiles(db.pool)
  allowAgent = await makeKeyedAgent(db.pool, 'alice', 'allowed')
  askAgent = await makeKeyedAgent(db.pool, 'alice', 'asker')
  const allowConnection = await makeConnection(db.pool, deps, 'alice', 'gmail-allow')
  const askConnection = await makeConnection(db.pool, deps, 'alice', 'gmail-ask')
  await grant(db.pool, 'alice', allowAgent.id, allowConnection.id)
  await grant(db.pool, 'alice', askAgent.id, askConnection.id)
  await setRule(db.pool, 'alice', { connectionId: allowConnection.id, action: 'allow' })
  allowTool = 'gmail-allow__send_message'
  askTool = 'gmail-ask__send_message'

  // A "database" that accepts connections and never says anything.
  silent = createServer((socket) => {
    sockets.add(socket)
  })
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve))
  silentPort = (silent.address() as { port: number }).port
})

afterAll(async () => {
  for (const socket of sockets) socket.destroy()
  await new Promise<void>((resolve) => silent.close(() => resolve()))
  await db.drop()
})

function depsWith(pool: Pool): Deps {
  return { config: testConfig(db.url, { HOLD_SECONDS: '1' }).shared, pool, log: createLogger(() => {}) }
}

/** A pool whose queries fail when `fails(sql)` says so, also inside transactions. */
function failingPool(fails: (sql: string) => boolean): Pool {
  const real = db.pool
  const check = (sql: unknown) => {
    const text = typeof sql === 'string' ? sql : String((sql as { text?: unknown }).text)
    if (fails(text)) throw new Error('database down')
  }
  const query = (async (sql: unknown, params?: unknown) => {
    check(sql)
    return real.query(sql as string, params as unknown[])
  }) as Pool['query']
  return {
    query,
    connect: async () => {
      const client = await real.connect()
      const query = client.query
      const release = client.release
      const original = query.bind(client)
      // The client goes back to the shared pool: undo the wrapping then.
      client.release = ((destroy?: boolean | Error) => {
        client.query = query
        client.release = release
        return release.call(client, destroy)
      }) as typeof client.release
      client.query = (async (sql: unknown, params?: unknown) => {
        check(sql)
        return original(sql as string, params as unknown[])
      }) as typeof client.query
      return client
    },
  } as unknown as Pool
}

/** Every kind of request an agent can make. None may come back as a result. */
function everyRequest(): Array<[string, KeyedAgent, unknown]> {
  return [
    ['tools/list', allowAgent, listRequest()],
    ['an allowed call', allowAgent, callRequest(allowTool, SEND_ARGS)],
    ['a held call', askAgent, callRequest(askTool, SEND_ARGS)],
    ['check_call', allowAgent, callRequest('check_call', { id: '00000000-0000-4000-8000-000000000000' })],
    ['initialize', allowAgent, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } }],
  ]
}

describe('guarantee 22: with the database down, every request is refused', () => {
  it('a database that refuses connections: every request is 503, nothing is allowed', async () => {
    const pool = new pg.Pool({ connectionString: 'postgres://postgres:postgres@127.0.0.1:1/none', connectionTimeoutMillis: 1_000 })
    pool.on('error', () => {})
    const runner = fakeRunner(depsWith(db.pool))
    const app = submitApp(depsWith(pool), runner)
    for (const [, agent, body] of everyRequest()) {
      const answer = await post(app, 'alice', agent.key, body)
      expect(answer.status).toBe(503)
      expect(answer.body?.result).toBeUndefined()
    }
    expect(runner.runs).toEqual([])
    // A well-formed key at a profile that is not configured takes the same
    // path: it is not told apart (401) from a configured one (503).
    for (const profile of ['carol', 'bob']) {
      expect((await post(app, profile, allowAgent.key, listRequest())).status).toBe(503)
    }
    await pool.end()
  })

  it('a database that never answers: every request is 503 after the connection timeout', async () => {
    const pool = new pg.Pool({ connectionString: `postgres://postgres:postgres@127.0.0.1:${silentPort}/none`, connectionTimeoutMillis: 300 })
    pool.on('error', () => {})
    const runner = fakeRunner(depsWith(db.pool))
    const app = submitApp(depsWith(pool), runner)
    for (const [, agent, body] of everyRequest()) {
      const answer = await post(app, 'alice', agent.key, body)
      expect(answer.status).toBe(503)
      expect(answer.body?.result).toBeUndefined()
    }
    expect(runner.runs).toEqual([])
    await pool.end().catch(() => {})
  })

  it('a database that fails after the key check: the list is an error, a call is refused, and no call is made', async () => {
    // The key check and the budget work (the budget's UPDATE runs in a
    // transaction of its own, so BEGIN and COMMIT work too); every other statement fails.
    const pool = failingPool(
      (sql) => !sql.includes('FROM agents WHERE key_hash') && !sql.includes('UPDATE agents a') && !sql.startsWith('BEGIN') && sql !== 'COMMIT',
    )
    const runner = fakeRunner(depsWith(db.pool))
    const app = submitApp(depsWith(pool), runner)
    const before = await countCalls(db.pool)

    const list = await post(app, 'alice', allowAgent.key, listRequest())
    expect(list.body?.result).toBeUndefined()
    expect(list.body?.error?.code).toBe(-32603)

    for (const [agent, tool] of [[allowAgent, allowTool], [askAgent, askTool]] as const) {
      const call = await post(app, 'alice', agent.key, callRequest(tool, SEND_ARGS))
      expect(call.body?.result?.isError).toBe(true)
      // Before a call existed, it is certain that nothing ran.
      expect(resultText(call)).toContain('Nothing was stored and nothing ran')
    }
    expect(await countCalls(db.pool)).toBe(before)
    expect(runner.runs).toEqual([])
  })

  it('a database that fails after the call was made: the answer does not claim that it did not run', async () => {
    let broken = false
    const pool = failingPool(() => broken)
    const deps = depsWith(pool)
    const app = submitApp(deps, fakeRunner(deps), async () => {
      // The call exists now; the database goes away during the hold.
      broken = true
    })
    const answer = await post(app, 'alice', askAgent.key, callRequest(askTool, SEND_ARGS))
    expect(answer.body?.result?.isError).toBe(true)
    const text = resultText(answer)
    expect(text).toContain('may or may not run')
    expect(text).toContain('Do not call the tool again')
    expect(text).not.toContain('nothing ran')
    expect(text).toMatch(/Call id: [0-9a-f-]{36}/)
  })
})
