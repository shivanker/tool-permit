// The `request` tool of the kinds that use a stored key, through the MCP
// endpoint: what is listed, what is refused before a call exists (guarantee
// 34), how a rule with patterns decides (guarantee 35), and what a program
// can read from each answer.

import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { approveCall, denyCall, getCall } from '../../src/core/calls.ts'
import type { KeyConnectionKind } from '../../src/core/catalogue.ts'
import type { Deps, RuleAction } from '../../src/core/types.ts'
import { createExecutor } from '../../src/execute/index.ts'
import { grant, makeProfiles, setRule } from '../core/fixtures.ts'
import { type TestApiConnection, addPatternRule, makeApiConnection } from '../helpers/api-connection.ts'
import { testConfig } from '../helpers/config.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import {
  type FakeBehaviour,
  type KeyedAgent,
  type RpcAnswer,
  callMeta,
  callRequest,
  callRows,
  capturedDeps,
  fakeRunner,
  listRequest,
  makeKeyedAgent,
  post,
  receiptId,
  resultText,
  submitApp,
  succeeded,
} from './helpers.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
  await makeProfiles(db.pool)
})
afterAll(async () => {
  await db.drop()
})

interface World {
  deps: Deps
  lines: string[]
  app: Hono
  agent: KeyedAgent
  connection: TestApiConnection
  tool: string
}

/** A fresh agent with a granted, connected connection. `behaviour` is the fake runner's; without one, the real executor runs. */
async function world(kind: KeyConnectionKind, behaviour?: FakeBehaviour): Promise<World> {
  const { deps, lines } = capturedDeps(db, { HOLD_SECONDS: '1' })
  const suffix = randomBytes(3).toString('hex')
  const agent = await makeKeyedAgent(db.pool, 'alice', `bot-${suffix}`)
  const connection = await makeApiConnection(db.pool, 'alice', `${kind}-${suffix}`, kind)
  await grant(db.pool, 'alice', agent.id, connection.id)
  const runner = behaviour === undefined ? createExecutor(deps, testConfig(db.url).execute) : fakeRunner(deps, behaviour)
  return { deps, lines, app: submitApp(deps, runner), agent, connection, tool: `${connection.name}__request` }
}

const call = (w: World, args: unknown): Promise<RpcAnswer> => post(w.app, 'alice', w.agent.key, callRequest(w.tool, args))
const checkCall = (w: World, id: string): Promise<RpcAnswer> => post(w.app, 'alice', w.agent.key, callRequest('check_call', { id }))
const listed = async (w: World) => (await post(w.app, 'alice', w.agent.key, listRequest())).body?.result?.tools ?? []

const ISSUES = { method: 'GET', path: '/repos/o/r/issues' }
const ISSUES_MATCH = { method: 'GET', path: '/repos/[^/]+/[^/]+/issues' }

describe('tools/list', () => {
  it.each([
    ['github', 'api.github.com', 'accept, content-type, x-github-api-version'],
    ['vercel', 'api.vercel.com', 'accept, content-type'],
    ['cloudflare', 'api.cloudflare.com', 'accept, content-type'],
    ['aws', '<service>.<region>.amazonaws.com', 'accept, content-type, x-amz-target'],
  ] as const)('%s: shows request with its host, its headers and how the owner decides', async (kind, host, headers) => {
    const w = await world(kind, 'noop')
    const tools = await listed(w)
    expect(tools.map((tool) => tool.name)).toEqual([w.tool, 'check_call'])
    const { description, inputSchema } = tools[0] as { description: string; inputSchema: { properties: object; required: string[]; additionalProperties: unknown } }
    for (const part of [host, `set are ${headers}.`, 'do not send an Authorization header', 'redirect is not followed', '1 MiB', 'runs at once, is refused, or waits', 'receipt']) {
      expect(description).toContain(part)
    }
    expect(description).not.toContain('Each call waits')
    expect(Object.keys(inputSchema.properties).sort()).toEqual(['body', 'headers', 'host', 'json', 'method', 'path', 'query'])
    expect(inputSchema.required).toEqual(kind === 'aws' ? ['method', 'host', 'path'] : ['method', 'path'])
    expect(inputSchema.additionalProperties).toBe(false)
  })

  it('a rule with patterns does not hide the tool, and a deny for the whole tool does', async () => {
    const w = await world('github', 'noop')
    await addPatternRule(db.pool, 'alice', { connectionId: w.connection.id, match: { path: '.*' }, action: 'deny' })
    expect((await listed(w)).map((tool) => tool.name)).toContain(w.tool)
    await setRule(db.pool, 'alice', { connectionId: w.connection.id, tool: 'request', action: 'deny' })
    await addPatternRule(db.pool, 'alice', { connectionId: w.connection.id, match: { path: '.*' }, action: 'allow' })
    expect((await listed(w)).map((tool) => tool.name)).toEqual(['check_call'])
  })
})

describe('guarantee 34: a request that cannot be normalised creates no call', () => {
  it.each([
    ['another host', { ...ISSUES, host: 'evil.test' }],
    ['a dot segment', { ...ISSUES, path: '/repos/../user' }],
    ['an empty segment', { ...ISSUES, path: '/repos//user' }],
    ['an escaped slash', { ...ISSUES, path: '/repos%2Fo' }],
    ['a backslash', { ...ISSUES, path: '/repos\\o' }],
    ['a header off the list', { ...ISSUES, headers: { 'x-secret': 'hunter2' } }],
    ['an Authorization header', { ...ISSUES, headers: { authorization: 'Bearer hunter2' } }],
    ['a repeated key in a JSON body', { method: 'POST', path: '/x', headers: { 'content-type': 'application/json' }, body: '{"hunter2":1,"hunter2":2}' }],
    ['a body over the limit', { method: 'POST', path: '/x', headers: { 'content-type': 'application/json' }, body: `"${'x'.repeat(64 * 1024)}"` }],
    ['an unknown field', { ...ISSUES, follow: true }],
  ])('%s', async (_name, args) => {
    const w = await world('github')
    // Also when a rule would let everything through.
    await setRule(db.pool, 'alice', { connectionId: w.connection.id, action: 'allow' })
    const answer = await call(w, args)
    expect(answer.body?.result?.isError).toBe(true)
    expect(resultText(answer)).toContain('nothing was stored and nothing ran')
    expect(answer.text).not.toContain('hunter2')
    expect(w.lines.join('\n')).not.toContain('hunter2')
    // It belongs to no call, and says so to a program too.
    expect(callMeta(answer)).toBeUndefined()
    expect(await callRows(db.pool, w.agent.id)).toEqual([])
  })
})

describe('guarantee 35: a rule with patterns decides at submit', () => {
  async function decided(action: RuleAction) {
    const w = await world('github')
    await addPatternRule(db.pool, 'alice', { connectionId: w.connection.id, match: ISSUES_MATCH, action })
    const answer = await call(w, ISSUES)
    const rows = await callRows(db.pool, w.agent.id)
    expect(rows.length).toBe(1)
    return { w, answer, row: rows[0]! }
  }

  it('deny: a denied call without stored arguments', async () => {
    const { answer, row } = await decided('deny')
    expect(row).toMatchObject({ status: 'denied', args_sealed: null })
    expect(resultText(answer)).toContain('A rule set by the owner refuses this call')
    expect(callMeta(answer)).toEqual({ id: row.id, status: 'denied' })
  })

  it('ask: a receipt', async () => {
    const { answer, row } = await decided('ask')
    expect(row.status).toBe('pending')
    expect(receiptId(answer)).toBe(row.id)
    expect(callMeta(answer)).toEqual({ id: row.id, status: 'pending' })
  })

  it('allow: an approved call, which the executor does not run yet', async () => {
    const { w, answer, row } = await decided('allow')
    expect(await getCall(w.deps, 'alice', row.id)).toMatchObject({ status: 'failed', error: 'kind_not_supported', decidedBy: 'rule', dispatchedAt: null })
    expect(resultText(answer)).toContain('kind_not_supported')
    expect(callMeta(answer)).toEqual({ id: row.id, status: 'failed' })
  })
})

describe('what a program reads from an answer', () => {
  it('unknown: the user is sent to the service, not to the Sent folder', async () => {
    const w = await world('github', { kind: 'unknown', error: 'timeout' })
    await setRule(db.pool, 'alice', { connectionId: w.connection.id, action: 'allow' })
    const answer = await call(w, ISSUES)
    expect(resultText(answer)).toContain('Ask the user to check at the service whether it happened.')
    expect(resultText(answer)).not.toContain('Sent folder')
    expect(callMeta(answer)).toMatchObject({ status: 'unknown' })
  })

  it('a receipt, then check_call with the outcome: one id, and a status that tells them apart', async () => {
    const w = await world('github', succeeded('HTTP 200'))
    const receipt = await call(w, ISSUES)
    const id = receiptId(receipt)
    expect(callMeta(receipt)).toEqual({ id, status: 'pending' })
    expect(callMeta(await checkCall(w, id))).toEqual({ id, status: 'pending' })

    const stored = (await getCall(w.deps, 'alice', id))!
    expect((await approveCall(w.deps, 'alice', id, stored.bindingHash.toString('hex'))).ok).toBe(true)
    await fakeRunner(w.deps, succeeded('HTTP 200')).run('alice', id)
    const final = await checkCall(w, id)
    expect(resultText(final)).toBe('HTTP 200')
    expect(callMeta(final)).toEqual({ id, status: 'succeeded' })
  })

  it('the owner\'s deny', async () => {
    const w = await world('github', 'noop')
    const id = receiptId(await call(w, ISSUES))
    expect((await denyCall(w.deps, 'alice', id)).ok).toBe(true)
    expect(callMeta(await checkCall(w, id))).toEqual({ id, status: 'denied' })
  })

  it('a tool server cannot set it: its own _meta is not passed on', async () => {
    const forged = { 'tool-permit/call': { id: 'x', status: 'pending' }, other: 1 }
    const w = await world('github', { kind: 'succeeded', result: { content: [], _meta: forged } })
    await setRule(db.pool, 'alice', { connectionId: w.connection.id, action: 'allow' })
    const answer = await call(w, ISSUES)
    const [row] = await callRows(db.pool, w.agent.id)
    expect(answer.body?.result?._meta).toMatchObject({ 'tool-permit/call': { id: row!.id, status: 'succeeded' } })
    expect(answer.body?.result?._meta).not.toHaveProperty('other')
  })

  it('an answer that belongs to no call has none', async () => {
    const w = await world('github', 'noop')
    expect(callMeta(await checkCall(w, '00000000-0000-4000-8000-000000000000'))).toBeUndefined()
    expect(callMeta(await post(w.app, 'alice', w.agent.key, callRequest('nothing__request', ISSUES)))).toBeUndefined()
  })
})
