// One send from request to result, through every module at once: a real
// login, the owner's API, the agents' endpoint, the executor, Postgres and
// the fake Google. Nothing is replaced by a fake except Google and the push
// service.
//
// Guarantees 1 (a held call reaches the tool server only after the owner
// approves it, and its result is recorded), 2 (a denied call never reaches
// it, and the agent gets the reason), 10 (an approved call runs after the
// agent has gone; check_call answers only the agent that made the call),
// 12 (Google's form is shown to the owner), 14 (profiles), 19 (push text)
// and 21 (the log of a whole send holds no argument, result, key or token).

import type { Hono } from 'hono'
import { generateVAPIDKeys } from 'web-push'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Config } from '../../src/config.ts'
import { createLogger } from '../../src/core/log.ts'
import { type PushTarget, createNotifier } from '../../src/core/notify.ts'
import { createApp } from '../../src/create-app.ts'
import type { CallDetail, CallList, Connection, ConnectStarted, CreatedAgent } from '../../src/decide/api-types.ts'
import { syncProfiles } from '../../src/migrate.ts'
import { fakeSubscription } from '../api/fixture.ts'
import { type FakeGoogle, signIn, startFakeGoogle } from '../fake-google/server.ts'
import { testConfig } from '../helpers/config.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { type Browser, enrol } from '../helpers/login.ts'
import { callRequest, listRequest, post, receiptId, resultText, waitFor } from '../mcp/helpers.ts'

const HOLD_SECONDS = 3

let db: TestDatabase
let fake: FakeGoogle
let config: Config
let app: Hono
let alice: Browser
let bob: Browser
const log: string[] = []
const pushes: { endpoint: string; payload: string }[] = []
/** Values that must never show up in a log line. */
const sensitive: string[] = []

let connectionId: string
let agent: CreatedAgent
let bobAgent: CreatedAgent
let aliceDevice: string

const json = async <T>(response: Response): Promise<T> => (await response.json()) as T
const mcpHost = () => new URL(config.shared.mcpOrigin).host
/** A request of an agent to the agents' host name. */
const asAgent = (profile: string, key: string, body: unknown) => post(app, profile, key, body, { headers: { host: mcpHost() } })

function mail(tag: string) {
  const args = { to: [`dana-${tag}@example.com`], cc: [`cc-${tag}@example.com`], subject: `Subject ${tag}`, body: `Body text ${tag}\nsecond line` }
  sensitive.push(`dana-${tag}`, `cc-${tag}`, `Subject ${tag}`, `Body text ${tag}`)
  return args
}

async function openCalls(browser: Browser): Promise<CallList['calls']> {
  return (await json<CallList>(await browser.request('GET', '/api/calls', { query: { view: 'open' } }))).calls
}
const card = async (browser: Browser, id: string) => browser.request('GET', `/api/calls/${id}`)

/**
 * Waits until the profile has exactly one open call whose agent is being
 * held, and returns its card. (The call exists a moment before the hold marks
 * it as waited for.)
 */
async function theHeldCall(browser: Browser): Promise<CallDetail> {
  let found: CallDetail | null = null
  await waitFor(async () => {
    const calls = await openCalls(browser)
    if (calls.length !== 1 || !calls[0]!.agentWaiting) return false
    found = await json<CallDetail>(await card(browser, calls[0]!.id))
    return found.agentWaiting
  })
  return found as unknown as CallDetail
}

async function createAgent(browser: Browser, name: string, connections: string[]): Promise<CreatedAgent> {
  const created = await json<CreatedAgent>(await browser.request('POST', '/api/agents', { body: { name } }))
  sensitive.push(created.key)
  const granted = await browser.request('PUT', `/api/agents/${created.agent.id}/grants`, { body: { connectionIds: connections } })
  expect(granted.status).toBe(200)
  return created
}

beforeAll(async () => {
  db = await createTestDatabase()
  fake = await startFakeGoogle()
  const vapid = generateVAPIDKeys()
  config = testConfig(db.url, {
    TEST_GOOGLE_BASE_URL: fake.baseUrl,
    GOOGLE_CLIENT_ID: fake.clientId,
    GOOGLE_CLIENT_SECRET: fake.clientSecret,
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: 'mailto:owner@example.test',
    HOLD_SECONDS: String(HOLD_SECONDS),
  })
  sensitive.push(fake.clientSecret, vapid.privateKey)
  // As in Google's console: the client's one registered redirect URI.
  fake.redirectUris.push(`${config.shared.appOrigin}/oauth/callback`)
  await syncProfiles(db.pool, config.shared.profiles)
  const logger = createLogger((line) => log.push(line))
  // The push service is the one outside party that is faked here: the
  // sender records what would go out.
  const notifier = createNotifier(
    { config: config.shared, pool: db.pool, log: logger },
    {
      send: async (target: PushTarget, payload: string) => {
        pushes.push({ endpoint: target.endpoint, payload })
        return { statusCode: 201 }
      },
    },
  )
  app = createApp({ config, pool: db.pool, log: logger, notifier })

  alice = (await enrol(app, db.pool, config, 'alice')).browser
  bob = (await enrol(app, db.pool, config, 'bob')).browser

  // Each person's phone.
  for (const browser of [alice, bob]) {
    const device = fakeSubscription()
    sensitive.push(device.endpoint)
    if (browser === alice) aliceDevice = device.endpoint
    expect((await browser.request('POST', '/api/push/subscriptions', { body: device })).status).toBe(200)
  }

  // Alice connects her Gmail: create, sign in at (the fake) Google, finish.
  const created = await json<Connection>(await alice.request('POST', '/api/connections', { body: { kind: 'gmail', name: 'gmail' } }))
  connectionId = created.id
  expect(created.url).toBe(fake.mcpUrl)
  const started = await json<ConnectStarted>(await alice.request('POST', `/api/connections/${connectionId}/connect`, { body: {} }))
  const query = await signIn(started.authorizationUrl)
  const finished = await alice.request('POST', '/api/oauth/finish', { body: { query: query.toString() } })
  expect(finished.status).toBe(200)

  agent = await createAgent(alice, 'claude', [connectionId])
  bobAgent = await createAgent(bob, 'codex', [])
}, 60_000)

afterAll(async () => {
  await fake.stop()
  await db.drop()
})

describe('setting up', () => {
  it('the connection is connected to the account that signed in, and its tokens are not readable', async () => {
    const { connections } = await json<{ connections: Connection[] }>(await alice.request('GET', '/api/connections'))
    expect(connections).toHaveLength(1)
    expect(connections[0]).toMatchObject({ status: 'connected', kind: 'gmail', name: 'gmail' })
    expect(connections[0]!.account).toMatch(/@/)
    expect(connections[0]!.tools.map((tool) => tool.exposedAs)).toEqual(['gmail__send_message'])
    expect((await json<{ connections: Connection[] }>(await bob.request('GET', '/api/connections'))).connections).toEqual([])

    const sealed = await db.pool.query<{ sealed: Buffer }>('SELECT sealed FROM secrets WHERE connection_id = $1', [connectionId])
    expect(sealed.rowCount).toBe(1)
    for (const secret of fake.issuedSecrets()) {
      sensitive.push(secret)
      expect(sealed.rows[0]!.sealed.toString('latin1')).not.toContain(secret)
    }
  })

  it('the agent sees the send tool and check_call, and nothing of Google\'s other tools', async () => {
    const answer = await asAgent('alice', agent.key, listRequest())
    const names = (answer.body?.result?.tools ?? []).map((tool) => tool.name)
    expect(names).toEqual(['gmail__send_message', 'check_call'])
    // Bob's agent has no grant, and no agent may use another profile's address.
    expect(((await asAgent('bob', bobAgent.key, listRequest())).body?.result?.tools ?? []).map((tool) => tool.name)).toEqual(['check_call'])
    expect((await asAgent('alice', bobAgent.key, listRequest())).status).toBe(401)
  })
})

describe('a send', () => {
  it('reaches Google only after the owner approves and answers Google\'s form, and the agent gets the result', async () => {
    fake.reset()
    fake.switches.confirmationRounds = 1
    pushes.length = 0
    const args = mail('one')

    // The agent asks. Its request is held.
    const asked = asAgent('alice', agent.key, callRequest('gmail__send_message', args))

    // The owner's phone: one push, to Alice's device only, without the mail.
    const pending = await theHeldCall(alice)
    await waitFor(async () => pushes.length === 1)
    expect(pushes[0]!.endpoint).toBe(aliceDevice)
    const payload = pushes[0]!.payload
    expect(payload).toContain('claude')
    expect(payload).toContain('send_message')
    expect(payload).toContain(pending.id)
    for (const value of [args.to[0]!, args.cc[0]!, args.subject, 'Body text one']) expect(payload).not.toContain(value)

    // The card shows exactly what will be sent, and that an agent waits.
    expect(pending).toMatchObject({ status: 'pending', agent: 'claude', connection: 'gmail', tool: 'send_message', agentWaiting: true })
    expect(pending.arguments).toEqual(args)
    expect(await openCalls(bob)).toEqual([])
    expect((await card(bob, pending.id)).status).toBe(404)
    // Nothing has reached Google.
    expect(fake.toolCalls()).toHaveLength(0)

    // Approve. Google answers with its own form, on the same screen.
    const approved = await json<CallDetail>(await alice.request('POST', `/api/calls/${pending.id}/approve`, { body: { bindingHash: pending.bindingHash } }))
    expect(approved.status).toBe('needs_confirmation')
    expect(approved.confirmation).toMatchObject({ round: 1 })
    expect(approved.confirmation!.message.length).toBeGreaterThan(0)
    expect(fake.toolCalls()).toHaveLength(1)
    expect(fake.sentMail).toHaveLength(0)

    // Only ALLOW_ONCE can be chosen.
    const always = await alice.request('POST', `/api/calls/${pending.id}/confirm`, {
      body: { confirmationId: approved.confirmation!.id, choice: 'ALLOW_TOOL_ALWAYS' },
    })
    expect(always.status).toBe(400)
    expect(fake.toolCalls()).toHaveLength(1)

    const confirmed = await json<CallDetail>(
      await alice.request('POST', `/api/calls/${pending.id}/confirm`, { body: { confirmationId: approved.confirmation!.id, choice: 'ALLOW_ONCE' } }),
    )
    expect(confirmed.status).toBe('succeeded')
    expect(confirmed.result).not.toBeNull()

    // Google got the mail once, exactly as approved, and no standing approval.
    expect(fake.sentMail).toHaveLength(1)
    expect(fake.sentMail[0]!.arguments).toEqual(args)
    expect(fake.toolCalls()).toHaveLength(2)
    expect(fake.standingApprovals).toHaveLength(0)

    // The agent's held request returns the result.
    const answer = await asked
    expect(answer.status).toBe(200)
    expect(answer.body?.result?.isError ?? false).toBe(false)
    expect(resultText(answer).length).toBeGreaterThan(0)
  })

  it('that the owner denies never reaches Google, and the agent gets the reason', async () => {
    fake.reset()
    const asked = asAgent('alice', agent.key, callRequest('gmail__send_message', mail('two')))
    const pending = await theHeldCall(alice)
    const denied = await json<CallDetail>(await alice.request('POST', `/api/calls/${pending.id}/deny`, { body: { reason: 'not to this address' } }))
    expect(denied.status).toBe('denied')

    const answer = await asked
    expect(answer.body?.result?.isError).toBe(true)
    expect(resultText(answer)).toContain('not to this address')
    expect(resultText(answer)).toContain('Do not retry')
    expect(fake.toolCalls()).toHaveLength(0)
    expect(fake.sentMail).toHaveLength(0)

    // A denied call cannot be approved afterwards.
    const late = await alice.request('POST', `/api/calls/${pending.id}/approve`, { body: { bindingHash: pending.bindingHash } })
    expect(late.status).toBe(409)
    expect(fake.toolCalls()).toHaveLength(0)
  })

  it('that is approved after the agent stopped waiting still runs, and only its own agent can collect the result', async () => {
    fake.reset()
    fake.switches.confirmationRounds = 0
    const args = mail('three')

    // Nobody decides within the hold: the agent gets a receipt.
    const receipt = await asAgent('alice', agent.key, callRequest('gmail__send_message', args))
    expect(receipt.body?.result?.isError ?? false).toBe(false)
    expect(resultText(receipt)).toContain('NOT run')
    const id = receiptId(receipt)
    expect(fake.toolCalls()).toHaveLength(0)

    // The card says that no agent is waiting. The owner sends it anyway.
    const waiting = await json<CallDetail>(await card(alice, id))
    expect(waiting).toMatchObject({ status: 'pending', agentWaiting: false })
    const sent = await json<CallDetail>(await alice.request('POST', `/api/calls/${id}/approve`, { body: { bindingHash: waiting.bindingHash } }))
    expect(sent.status).toBe('succeeded')
    expect(fake.sentMail).toHaveLength(1)
    expect(fake.sentMail[0]!.arguments).toEqual(args)

    // Another agent, also one of another profile, learns nothing.
    const other = await createAgent(alice, 'other-agent', [connectionId])
    const noSuch = resultText(await asAgent('alice', agent.key, callRequest('check_call', { id: '00000000-0000-4000-8000-000000000000' })))
    expect(resultText(await asAgent('alice', other.key, callRequest('check_call', { id })))).toBe(noSuch)
    expect(resultText(await asAgent('bob', bobAgent.key, callRequest('check_call', { id })))).toBe(noSuch)

    // The agent that made the call gets the result.
    const collected = await asAgent('alice', agent.key, callRequest('check_call', { id }))
    expect(collected.body?.result?.isError ?? false).toBe(false)
    expect(resultText(collected)).not.toBe(noSuch)
    // And asking again does not send again.
    expect(fake.sentMail).toHaveLength(1)
    expect(fake.toolCalls()).toHaveLength(1)
  })

  it('by a call with a field outside our schema is refused before anyone is asked', async () => {
    fake.reset()
    pushes.length = 0
    const before = (await openCalls(alice)).length
    const answer = await asAgent('alice', agent.key, callRequest('gmail__send_message', { ...mail('four'), draftId: 'r-123' }))
    expect(answer.body?.result?.isError).toBe(true)
    expect((await openCalls(alice)).length).toBe(before)
    expect(pushes).toHaveLength(0)
    expect(fake.toolCalls()).toHaveLength(0)
  })

  it('that a rule allows runs at once, without a push', async () => {
    fake.reset()
    fake.switches.confirmationRounds = 0
    pushes.length = 0
    const rule = await alice.request('PUT', '/api/rules', { body: { agentId: null, connectionId, tool: 'send_message', match: null, action: 'allow', note: null } })
    expect(rule.status).toBe(200)
    try {
      const args = mail('five')
      const answer = await asAgent('alice', agent.key, callRequest('gmail__send_message', args))
      expect(answer.body?.result?.isError ?? false).toBe(false)
      expect(fake.sentMail).toHaveLength(1)
      expect(fake.sentMail[0]!.arguments).toEqual(args)
      expect(pushes).toHaveLength(0)
    } finally {
      const { id } = await json<{ id: string }>(rule)
      expect((await alice.request('DELETE', `/api/rules/${id}`, { body: {} })).status).toBe(200)
    }
  })
})

describe('the log of all of it', () => {
  it('holds no argument, result, agent key, token, push endpoint or secret', () => {
    for (const secret of fake.issuedSecrets()) sensitive.push(secret)
    expect(log.length).toBeGreaterThan(20)
    for (const line of log) {
      for (const value of sensitive) {
        if (line.includes(value)) throw new Error(`a log line holds something it must not: ${line.slice(0, 100)}...`)
      }
    }
  })
})
