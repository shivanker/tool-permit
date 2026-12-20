// What the owner's API tests share: a database with the profiles alice and
// bob, the real app (createApp) with the real login, a fake executor whose
// run() finishes calls through the call store, and both owners enrolled and
// signed in.
//
// The log is captured. After the last test of a file, no log line may hold
// any of `secrets`: agent keys, push endpoints, argument values and results
// that the tests used.

import { createECDH, randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { generateRequestDetails, generateVAPIDKeys } from 'web-push'
import { afterAll, beforeAll, expect } from 'vitest'
import type { Config } from '../../src/config.ts'
import { createApp } from '../../src/create-app.ts'
import { type Call, type ClaimedRun, claimCall, createCall, finishCall, markDispatched } from '../../src/core/calls.ts'
import { createLogger } from '../../src/core/log.ts'
import { type Notifier, type PushSender, type PushTarget, createNotifier } from '../../src/core/notify.ts'
import type { ApiKeyInput, ConnectError, Deps, Executor, Outcome } from '../../src/core/types.ts'
import type { RequestOptions } from 'web-push'
import { createAuth } from '../../src/decide/auth.ts'
import { createDecideRoutes } from '../../src/decide/routes.ts'
import { syncProfiles } from '../../src/migrate.ts'
import { testConfig } from '../helpers/config.ts'
import { makeApiConnection } from '../helpers/api-connection.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { Browser, type Enrolled, enrol } from '../helpers/login.ts'
import { SEND_ARGS, grant, makeAgent, makeConnection } from '../core/fixtures.ts'

/** What a successful fake run returns. A string that must never reach a log. */
export const RESULT_TEXT = 'Sent: message id 18c-very-private-result'

/**
 * An executor for tests. `run` really claims, marks and finishes the call
 * through src/core/calls.ts, so the states are the store's; what the tool
 * server "answered" comes from `outcomes` (one per run, oldest first) and
 * defaults to success.
 */
export class FakeExecutor implements Executor {
  readonly deps: Deps
  /** Every call of run(), as `profile:id`. */
  readonly runCalls: string[] = []
  /** The runs that claimed a call and "sent" it. */
  readonly sent: ClaimedRun[] = []
  /** What the next runs answer. Empty: success with RESULT_TEXT. */
  readonly outcomes: Outcome[] = []
  readonly startConnects: { profile: string; connectionId: string; sessionId: string }[] = []
  readonly finishConnects: { profile: string; sessionId: string; query: string }[] = []
  readonly setKeys: { profile: string; connectionId: string; key: ApiKeyInput; account: string | null }[] = []
  readonly refreshes: { profile: string; connectionId: string }[] = []
  readonly forgets: { profile: string; connectionId: string }[] = []
  /** If set, the next connect, finish, key or refresh throws it (once). */
  connectError: ConnectError | null = null

  constructor(deps: Deps) {
    this.deps = deps
  }

  async run(profile: string, callId: string): Promise<void> {
    this.runCalls.push(`${profile}:${callId}`)
    const claim = await claimCall(this.deps, profile, callId)
    if (claim.kind !== 'claimed') return
    if (!(await markDispatched(this.deps, profile, callId, claim.run.runToken))) return
    this.sent.push(claim.run)
    const outcome: Outcome = this.outcomes.shift() ?? {
      kind: 'succeeded',
      result: { content: [{ type: 'text', text: RESULT_TEXT }] },
    }
    await finishCall(this.deps, profile, callId, claim.run.runToken, outcome)
  }

  private takeError(): void {
    const error = this.connectError
    this.connectError = null
    if (error !== null) throw error
  }

  async startConnect(profile: string, connectionId: string, sessionId: string) {
    this.startConnects.push({ profile, connectionId, sessionId })
    this.takeError()
    return { authorizationUrl: `https://accounts.example.test/authorize?state=${connectionId}` }
  }

  async finishConnect(profile: string, sessionId: string, query: URLSearchParams) {
    this.finishConnects.push({ profile, sessionId, query: query.toString() })
    this.takeError()
    return { connectionId: query.get('connection') ?? '' }
  }

  async setKey(profile: string, connectionId: string, key: ApiKeyInput, account: string | null) {
    this.setKeys.push({ profile, connectionId, key, account })
    this.takeError()
  }

  async refreshTools(profile: string, connectionId: string) {
    this.refreshes.push({ profile, connectionId })
    this.takeError()
  }

  async forget(profile: string, connectionId: string) {
    this.forgets.push({ profile, connectionId })
  }
}

/** One message that the fake push service received. */
export interface SentPush {
  endpoint: string
  payload: string
  options: RequestOptions
}

/**
 * A fake push service: records each send and answers with the status set
 * for its endpoint (default 201). It also has web-push build the real
 * request (encryption and VAPID signature), so a send with bad keys fails as
 * it would for real. Nothing leaves the process.
 */
export class FakePushService {
  readonly received: SentPush[] = []
  /** Endpoint → HTTP status the push service answers. */
  readonly statuses = new Map<string, number>()
  /** Endpoints whose send never finishes. */
  readonly hang = new Set<string>()

  readonly send: PushSender = async (target: PushTarget, payload: string, options: RequestOptions) => {
    generateRequestDetails(target, payload, options)
    this.received.push({ endpoint: target.endpoint, payload, options })
    if (this.hang.has(target.endpoint)) return new Promise(() => {})
    const status = this.statuses.get(target.endpoint) ?? 201
    if (status >= 300) throw Object.assign(new Error('Received unexpected response code'), { statusCode: status })
    return { statusCode: status }
  }
}

/** A subscription as a browser makes it: a real P-256 public key and a 16-byte secret. */
export function fakeSubscription(): { endpoint: string; keys: { p256dh: string; auth: string } } {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    endpoint: `https://push.example.test/send/${randomBytes(12).toString('base64url')}`,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  }
}

export interface ApiFixture {
  db: TestDatabase
  config: Config
  deps: Deps
  app: Hono
  executor: FakeExecutor
  push: FakePushService
  /** A notifier with the fake push service, for tests that call it directly. */
  notifier: Notifier
  logLines: string[]
  /** Text that must appear in no log line. Tests add to it. */
  secrets: string[]
  alice: Enrolled
  bob: Enrolled
  /** The app with the decide routes only, using `notifier`: for the push routes. Shares the database, so the same cookies work. */
  pushApp: Hono
}

export function useApiFixture(overrides: Record<string, string | undefined> = {}): ApiFixture {
  const f = {} as ApiFixture
  beforeAll(async () => {
    f.db = await createTestDatabase()
    const vapid = generateVAPIDKeys()
    f.config = testConfig(f.db.url, {
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      VAPID_SUBJECT: 'mailto:owner@example.test',
      ...overrides,
    })
    await syncProfiles(f.db.pool, f.config.shared.profiles)
    f.logLines = []
    f.secrets = [...Object.values(SEND_ARGS).flat(), RESULT_TEXT]
    const log = createLogger((line) => f.logLines.push(line))
    f.deps = { config: f.config.shared, pool: f.db.pool, log }
    f.executor = new FakeExecutor(f.deps)
    f.push = new FakePushService()
    f.notifier = createNotifier(f.deps, { send: f.push.send, timeoutMs: 200 })
    f.app = createApp({ config: f.config, pool: f.db.pool, log, executor: f.executor })
    f.pushApp = new Hono().route('/api', createDecideRoutes(f.deps, f.executor, createAuth(f.deps), { notifier: f.notifier }))
    f.alice = await enrol(f.app, f.db.pool, f.config, 'alice')
    f.bob = await enrol(f.app, f.db.pool, f.config, 'bob')
  })
  afterAll(async () => {
    if (f.db === undefined) return
    try {
      for (const secret of f.secrets) {
        const leaked = f.logLines.filter((line) => line.includes(secret))
        expect(leaked, 'a log line holds a secret').toEqual([])
      }
    } finally {
      await f.db.drop()
    }
  })
  return f
}

/** The same signed-in owner, talking to another app (for example `pushApp`). */
export function sameSession(enrolled: Enrolled, app: Hono, appOrigin: string): Browser {
  const browser = new Browser(app, appOrigin)
  for (const [name, value] of enrolled.browser.cookies) browser.cookies.set(name, value)
  return browser
}

let counter = 0
/** A name that no other row of the test file has. */
export function uniqueName(prefix: string): string {
  counter += 1
  return `${prefix}-${counter}-${randomBytes(2).toString('hex')}`
}

export interface HeldCall {
  call: Call
  agentId: string
  connectionId: string
}

/**
 * A `pending` call of the profile: an agent and a connected connection made
 * in SQL (as test/core does), a grant, and a call through the store.
 */
export async function makeHeldCall(f: ApiFixture, profile: string, args: unknown = SEND_ARGS): Promise<HeldCall> {
  const agentId = await makeAgent(f.db.pool, profile, uniqueName('agent'))
  const connection = await makeConnection(f.db.pool, f.deps, profile, uniqueName('gmail'))
  await grant(f.db.pool, profile, agentId, connection.id)
  const result = await createCall(f.deps, { profile, agentId, connectionId: connection.id, tool: 'send_message', arguments: args })
  if (!result.ok) throw new Error(`createCall refused: ${result.reason}`)
  return { call: result.call, agentId, connectionId: connection.id }
}

/** The same for a connection of the kind `github` and a call of its tool `request`. */
export async function makeHeldRequest(f: ApiFixture, profile: string, args: unknown): Promise<HeldCall> {
  const agentId = await makeAgent(f.db.pool, profile, uniqueName('agent'))
  const connection = await makeApiConnection(f.db.pool, profile, uniqueName('github'), 'github')
  await grant(f.db.pool, profile, agentId, connection.id)
  const result = await createCall(f.deps, { profile, agentId, connectionId: connection.id, tool: 'request', arguments: args })
  if (!result.ok) throw new Error(`createCall refused: ${result.reason}`)
  return { call: result.call, agentId, connectionId: connection.id }
}

/** The profile's policy version. */
export async function policyVersion(f: ApiFixture, profile: string): Promise<number> {
  const result = await f.db.pool.query<{ v: string }>('SELECT policy_version AS v FROM profiles WHERE name = $1', [profile])
  return Number(result.rows[0]?.v)
}

/** A snapshot of every table the owner's API writes, to show that a refused request changed nothing. */
export async function snapshot(f: ApiFixture): Promise<unknown> {
  const tables = ['profiles', 'agents', 'connections', 'grants', 'rules', 'tool_changes', 'push_subscriptions']
  const out: Record<string, unknown> = {}
  for (const table of tables) {
    const order = table === 'profiles' ? 'name' : table === 'grants' ? 'agent_id, connection_id' : 'id'
    const rows = await f.db.pool.query(`SELECT * FROM ${table} ORDER BY ${order}`)
    // The agents' budget columns change with time, not with requests.
    out[table] = rows.rows.map((row) => (table === 'agents' ? { ...row, tokens: undefined, tokens_at: undefined } : row))
  }
  const calls = await f.db.pool.query(
    'SELECT id, status, decision, decided_at, deny_reason, approved_hash, confirmation_id, rounds, finished_at FROM calls ORDER BY id',
  )
  out.calls = calls.rows
  return out
}

/** The id of the session row behind a browser's cookie. */
export async function sessionIdOf(f: ApiFixture, enrolled: Enrolled): Promise<string> {
  const token = (enrolled.browser.sessionCookie() ?? '').split('.')[0]
  const result = await f.db.pool.query<{ id: string }>('SELECT id FROM session WHERE token = $1', [decodeURIComponent(token ?? '')])
  const id = result.rows[0]?.id
  if (id === undefined) throw new Error('no session row for the cookie')
  return id
}

/** Reads a JSON answer. */
export async function json<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T
}

/** The routes of an app under /api, as `METHOD path`, without middleware and catch-alls. */
export function apiRoutes(app: Hono): { method: string; path: string }[] {
  const seen = new Set<string>()
  const out: { method: string; path: string }[] = []
  for (const route of app.routes) {
    // The login's own routes (/api/auth/...) are tested in test/login.
    if (!route.path.startsWith('/api/') || route.path.startsWith('/api/auth/') || route.path.endsWith('*')) continue
    const key = `${route.method} ${route.path}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ method: route.method, path: route.path })
  }
  return out
}

/** Routes that need no session. */
export const OPEN_ROUTES = new Set(['GET /api/health', 'GET /api/cron/daily'])
