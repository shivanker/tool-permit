// One request of an API connection from the agent to the service and back,
// through every module at once: a real login, the owner's API, the agents'
// endpoint, the executor, Postgres and the fake API. The connection is made
// in SQL and its key stored through the executor.
//
// Guarantees 32 (one approval sends one request), 33 (what is sent is the
// request the card showed), 38 (a call made under one key does not run under
// another, and a forgotten key sends nothing), and 1, 2 and 21 for these
// kinds (nothing is sent before the approval or after a denial; the log holds
// no key, argument or answer).

import type { Hono } from 'hono'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Config } from '../../src/config.ts'
import { approveCall } from '../../src/core/calls.ts'
import { createLogger } from '../../src/core/log.ts'
import type { Deps, Executor } from '../../src/core/types.ts'
import { createApp } from '../../src/create-app.ts'
import type { CallDetail, CallList, CreatedAgent } from '../../src/decide/api-types.ts'
import { createExecutor } from '../../src/execute/index.ts'
import { syncProfiles } from '../../src/migrate.ts'
import { type FakeApi, startFakeApi } from '../fake-api/server.ts'
import { type Recorder, startRecorder } from '../fake-google/recorder.ts'
import { addPatternRule, makeApiConnection } from '../helpers/api-connection.ts'
import { testConfig } from '../helpers/config.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/db.ts'
import { type Browser, enrol } from '../helpers/login.ts'
import { callMeta, callRequest, post, resultText, type RpcAnswer, waitFor } from '../mcp/helpers.ts'

const TOKEN = 'github_pat_11FLOWTOKEN_abcdefghij'
const NEXT_TOKEN = 'github_pat_11NEXTTOKEN_abcdefghij'

let db: TestDatabase
let fake: FakeApi
let other: Recorder
let config: Config
let deps: Deps
let app: Hono
let executor: Executor
let alice: Browser
let agent: CreatedAgent
let connectionId: string
const log: string[] = []
/** Values that must never show up in a log line. */
const sensitive: string[] = [TOKEN, NEXT_TOKEN, 'argument-text', 'answer-text']

const json = async <T>(response: Response): Promise<T> => (await response.json()) as T
const ask = (args: Record<string, unknown>): Promise<RpcAnswer> =>
  post(app, 'alice', agent.key, callRequest('gh__request', args), { headers: { host: new URL(config.shared.mcpOrigin).host } })

/** Waits for the one open call whose agent is being held, and returns its card. */
async function theHeldCall(): Promise<CallDetail> {
  let id = ''
  await waitFor(async () => {
    const { calls } = await json<CallList>(await alice.request('GET', '/api/calls', { query: { view: 'open' } }))
    if (calls.length !== 1 || !calls[0]!.agentWaiting) return false
    id = calls[0]!.id
    return true
  })
  return json<CallDetail>(await alice.request('GET', `/api/calls/${id}`))
}
const approve = async (call: CallDetail) =>
  json<CallDetail>(await alice.request('POST', `/api/calls/${call.id}/approve`, { body: { bindingHash: call.bindingHash } }))

const COMMENT = { method: 'POST', path: '/repos/o/r/issues/1/comments?x=%7e', json: { body: 'argument-text', a: 1 } }

beforeAll(async () => {
  db = await createTestDatabase()
  fake = await startFakeApi()
  other = await startRecorder()
  config = testConfig(db.url, { TEST_API_BASE_URL: fake.baseUrl, HOLD_SECONDS: '10' })
  await syncProfiles(db.pool, config.shared.profiles)
  deps = { config: config.shared, pool: db.pool, log: createLogger((line) => log.push(line)) }
  app = createApp({ config, pool: db.pool, log: deps.log })
  executor = createExecutor(deps, config.execute)
  alice = (await enrol(app, db.pool, config, 'alice')).browser

  connectionId = (await makeApiConnection(db.pool, 'alice', 'gh', 'github')).id
  await executor.setKey('alice', connectionId, { token: TOKEN }, 'test key')
  await addPatternRule(db.pool, 'alice', { connectionId, match: { method: 'GET', path: '/repos/o/r(/.*)?' }, action: 'allow' })
  await addPatternRule(db.pool, 'alice', { connectionId, match: { method: 'POST', path: '/user/keys' }, action: 'deny' })
  agent = await json<CreatedAgent>(await alice.request('POST', '/api/agents', { body: { name: 'group-agent' } }))
  sensitive.push(agent.key)
  const granted = await alice.request('PUT', `/api/agents/${agent.agent.id}/grants`, { body: { connectionIds: [connectionId] } })
  expect(granted.status).toBe(200)
}, 60_000)

afterAll(async () => {
  await fake.stop()
  await other.stop()
  await db.drop()
})
beforeEach(() => {
  fake.reset()
})

describe('a request that a rule with patterns decides', () => {
  it('allowed: runs at once, and the agent gets the answer', async () => {
    fake.switches.body = '{"title":"answer-text"}'
    const answer = await ask({ method: 'GET', path: '/repos/o/r/issues', query: 'q=argument-text' })
    expect(resultText(answer)).toBe('HTTP 200\ncontent-type: application/json\n\n{"title":"answer-text"}')
    expect(answer.body?.result?.isError ?? false).toBe(false)
    expect(callMeta(answer)).toMatchObject({ status: 'succeeded' })
    expect(fake.requests).toHaveLength(1)
    expect(fake.requests[0]).toMatchObject({ method: 'GET', host: 'api.github.com', target: '/repos/o/r/issues?q=argument-text', body: '' })
    expect(fake.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`)
  })

  it('denied: never reaches the service', async () => {
    const answer = await ask({ method: 'POST', path: '/user/keys', json: { key: 'argument-text' } })
    expect(callMeta(answer)).toMatchObject({ status: 'denied' })
    expect(fake.requests).toHaveLength(0)
  })

  it('answered with a 500: succeeded, with isError, and sent once', async () => {
    fake.switches.status = 500
    const answer = await ask({ method: 'GET', path: '/repos/o/r' })
    expect(resultText(answer)).toMatch(/^HTTP 500\n/)
    expect(answer.body?.result?.isError).toBe(true)
    expect(callMeta(answer)).toMatchObject({ status: 'succeeded' })
    expect(fake.requests).toHaveLength(1)
    // The owner's history shows the status, from its own column.
    const { calls } = await json<CallList>(await alice.request('GET', '/api/calls', { query: { view: 'history' } }))
    expect(calls[0]).toMatchObject({ status: 'succeeded', httpStatus: 500 })
  })

  it('answered with a redirect: a 302 without its address, and nothing follows it', async () => {
    fake.switches.answer = 'redirect'
    fake.switches.redirectTo = `${other.baseUrl}/signed?token=answer-text`
    const answer = await ask({ method: 'GET', path: '/repos/o/r/zipball' })
    expect(resultText(answer)).toBe('HTTP 302\n\n')
    expect(answer.text).not.toContain(other.baseUrl)
    expect(fake.requests).toHaveLength(1)
    expect(other.requests).toHaveLength(0)
  })
})

describe('a request that the owner decides', () => {
  it('is sent once after the approval: exactly the request on the card, with the credential', async () => {
    fake.switches.status = 201
    fake.switches.body = '{"id":"answer-text"}'
    const asked = ask(COMMENT)
    const pending = await theHeldCall()
    expect(pending.arguments).toEqual({
      method: 'POST',
      host: 'api.github.com',
      path: '/repos/o/r/issues/1/comments',
      query: 'x=~',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1,"body":"argument-text"}',
    })
    expect(fake.requests).toHaveLength(0)

    expect((await approve(pending)).status).toBe('succeeded')
    expect(fake.requests).toHaveLength(1)
    const { headers, ...sent } = fake.requests[0]!
    expect(sent).toEqual({ method: 'POST', host: 'api.github.com', target: '/repos/o/r/issues/1/comments?x=~', body: '{"a":1,"body":"argument-text"}' })
    expect(headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'user-agent': 'tool-permit' })

    const answer = await asked
    expect(resultText(answer)).toBe('HTTP 201\ncontent-type: application/json\n\n{"id":"answer-text"}')
    // A second approval and another look send nothing more.
    expect((await alice.request('POST', `/api/calls/${pending.id}/approve`, { body: { bindingHash: pending.bindingHash } })).status).toBe(409)
    await executor.run('alice', pending.id)
    expect(fake.requests).toHaveLength(1)
  })

  it('never reaches the service if the owner denies it', async () => {
    const asked = ask(COMMENT)
    const pending = await theHeldCall()
    await alice.request('POST', `/api/calls/${pending.id}/deny`, { body: { reason: 'not this issue' } })
    expect(resultText(await asked)).toContain('not this issue')
    await executor.run('alice', pending.id)
    expect(fake.requests).toHaveLength(0)
  })

  it('fails if the key was replaced between the approval and the run, or before the approval', async () => {
    const asked = ask(COMMENT)
    const pending = await theHeldCall()
    // Approved in the store, as if the server stopped before it ran the call.
    expect((await approveCall(deps, 'alice', pending.id, pending.bindingHash)).ok).toBe(true)
    await executor.setKey('alice', connectionId, { token: NEXT_TOKEN }, 'next key')
    await executor.run('alice', pending.id)
    expect(callMeta(await asked)).toEqual({ id: pending.id, status: 'failed' })

    const askedAgain = ask(COMMENT)
    const second = await theHeldCall()
    await executor.setKey('alice', connectionId, { token: TOKEN }, 'test key')
    expect((await approve(second)).status).toBe('failed')
    expect(callMeta(await askedAgain)).toEqual({ id: second.id, status: 'failed' })
    expect(fake.requests).toHaveLength(0)
  })

  it('sends nothing once the key is forgotten', async () => {
    const asked = ask(COMMENT)
    const pending = await theHeldCall()
    await executor.forget('alice', connectionId)
    expect((await approve(pending)).status).toBe('failed')
    expect(resultText(await asked)).not.toContain(TOKEN)
    expect(fake.requests).toHaveLength(0)
  })
})

describe('the log of all of it', () => {
  it('holds no key, agent key, argument or answer', () => {
    expect(log.length).toBeGreaterThan(10)
    for (const line of log) {
      for (const value of sensitive) {
        if (line.includes(value)) throw new Error(`a log line holds something it must not: ${line.slice(0, 100)}...`)
      }
    }
  })
})
