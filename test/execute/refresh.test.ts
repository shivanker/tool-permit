// Refreshing the access token: the SDK refreshes after a 401, the vault saves
// the new tokens under the same generation only, and a refused refresh asks
// for a new sign-in. See docs/design.md, "Connecting Google", "Refresh".

import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { createLogger } from '../../src/core/log.ts'
import { createExecuteContext } from '../../src/execute/index.ts'
import { callTool } from '../../src/execute/upstream.ts'
import { readTokens } from '../../src/execute/vault.ts'
import { waitForLockWaiters } from '../core/fixtures.ts'
import { bearerOf, connectionRow, expectCleanLog, type Harness, policyVersion, startHarness } from './harness.ts'

let h: Harness

beforeAll(async () => {
  h = await startHarness()
})
afterAll(async () => {
  expectCleanLog(h)
  await h.stop()
})
beforeEach(() => {
  h.fake.reset()
  h.fake.switches.confirmationRounds = 0
})

async function connected() {
  const connectionId = await h.createConnection()
  await h.connect(connectionId)
  const stored = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
  h.fake.reset()
  h.fake.switches.confirmationRounds = 0
  return { connectionId, generation: stored!.generation, tokens: stored!.value.tokens }
}

const send = (connectionId: string, generation: number, beforeSend: () => Promise<boolean>) =>
  h.callTool({ profile: 'alice', connectionId, generation, tool: 'send_message', arguments: h.mailArgs(), beforeSend })

const refreshRequests = () =>
  h.fake.requests.filter((request) => (request.body as { grant_type?: string } | null)?.grant_type === 'refresh_token')

/**
 * Two calls whose access token expired. The first sends its refresh, which
 * Google holds; the second gets its 401 and waits for the connection's
 * refresh lock, without sending a refresh of its own. Then Google answers.
 */
async function twoCallsRefreshing(connectionId: string, generation: number) {
  h.fake.expireAccessTokens()
  const release = h.fake.holdRefresh()
  const first = send(connectionId, generation, h.counter().beforeSend)
  await waitFor(() => refreshRequests().length === 1)
  const second = send(connectionId, generation, h.counter().beforeSend)
  await waitFor(() => h.fake.toolCalls().length === 2)
  await waitForLockWaiters(h.db.pool, 1)
  const refreshesWhileWaiting = refreshRequests().length
  release()
  return { outcomes: await Promise.all([first, second]), refreshesWhileWaiting }
}

/**
 * A pool whose save of a refresh waits for `gate` before its first statement
 * (the read of the connection's row): Google has answered the refresh, and
 * the run has not begun to save the new tokens.
 */
function poolWithSlowSave(gate: () => Promise<unknown>) {
  return new Proxy(h.db.pool, {
    get(target, name) {
      if (name !== 'connect') return Reflect.get(target, name, target)
      // pool.query calls connect with a callback; only tx() calls it without.
      return async (...callback: unknown[]) => {
        if (callback.length > 0) return (target.connect as (...a: unknown[]) => unknown)(...callback)
        const client = await target.connect()
        return new Proxy(client, {
          get(inner, key, receiver) {
            if (key !== 'query') return Reflect.get(inner, key, receiver)
            return async (...args: unknown[]) => {
              if (typeof args[0] === 'string' && /^SELECT generation, status FROM connections .* FOR SHARE$/.test(args[0])) await gate()
              return (inner.query as (...a: unknown[]) => Promise<unknown>).apply(inner, args)
            }
          },
        })
      }
    },
  })
}

describe('two calls that refresh at once', () => {
  test('one refresh at a time: the second call waits, then uses the tokens the first saved, and sends no refresh', async () => {
    const { connectionId, generation } = await connected()
    const before = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    h.fake.switches.rotateRefreshTokens = true
    const { outcomes, refreshesWhileWaiting } = await twoCallsRefreshing(connectionId, generation)
    expect(refreshesWhileWaiting).toBe(1)
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(['succeeded', 'succeeded'])
    expect(refreshRequests()).toHaveLength(1)
    expect(h.fake.sentMail).toHaveLength(2)
    expect((await connectionRow(h, connectionId)).status).toBe('connected')
    // One saved refresh, and the stored refresh token is the rotated one.
    const after = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    expect(after!.revision).toBe(before!.revision + 1)
    expect(after!.value.tokens.refresh_token).not.toBe(before!.value.tokens.refresh_token)
    // Both second requests carried the one refreshed access token.
    const bearers = h.fake.toolCalls().map(bearerOf)
    expect(bearers[2]).toBe(after!.value.tokens.access_token)
    expect(bearers[3]).toBe(after!.value.tokens.access_token)
    // And the stored credentials work: the next call refreshes with them.
    h.fake.requests.length = 0
    h.fake.expireAccessTokens()
    expect((await send(connectionId, generation, h.counter().beforeSend)).kind).toBe('succeeded')
  })

  test('without rotation: the same, one refresh and one save', async () => {
    const { connectionId, generation } = await connected()
    const before = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    const { outcomes } = await twoCallsRefreshing(connectionId, generation)
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(['succeeded', 'succeeded'])
    expect(h.fake.sentMail).toHaveLength(2)
    const after = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    expect(after!.revision).toBe(before!.revision + 1)
    expect((await connectionRow(h, connectionId)).status).toBe('connected')
  })

  test('a refused refresh cannot disable a refresh that succeeded and has not saved yet', async () => {
    // The review's interleaving: Google rotates A's refresh token; before A
    // saves it, B refreshes with the old one and is refused. B must not mark
    // the connection needs_reauth, and A's new token must not be lost.
    const { connectionId, generation } = await connected()
    h.fake.switches.rotateRefreshTokens = true
    h.fake.expireAccessTokens()
    let secondDone = false
    let markSecondDone = () => {}
    const second = new Promise<void>((resolve) => {
      markSecondDone = () => {
        secondDone = true
        resolve()
      }
    })
    // A saves only once B has finished, or after 1.5 s if B cannot finish first.
    const slow = poolWithSlowSave(() => Promise.race([second, new Promise((resolve) => setTimeout(resolve, 1_500))]))
    const ctxA = { ...createExecuteContext({ config: h.config.shared, pool: h.db.pool, log: createLogger(() => {}) }, h.config.execute), pool: slow }
    const release = h.fake.holdRefresh()
    const a = callTool(ctxA, { profile: 'alice', connectionId, generation, tool: 'send_message', arguments: h.mailArgs(), beforeSend: h.counter().beforeSend })
    await waitFor(() => refreshRequests().length === 1)
    const b = send(connectionId, generation, h.counter().beforeSend).then((outcome) => {
      markSecondDone()
      return outcome
    })
    await waitFor(() => h.fake.toolCalls().length === 2)
    await new Promise((resolve) => setTimeout(resolve, 100))
    // Google answers A's refresh first (it rotates the token), then anything else.
    release(1)
    await new Promise((resolve) => setTimeout(resolve, 50))
    release()
    const outcomes = await Promise.all([a, b])

    expect(outcomes.map((outcome) => outcome.kind)).toEqual(['succeeded', 'succeeded'])
    expect(secondDone).toBe(true)
    expect((await connectionRow(h, connectionId)).status).toBe('connected')
    expect(h.fake.sentMail).toHaveLength(2)
    // The rotated token was saved, and it works.
    h.fake.requests.length = 0
    h.fake.expireAccessTokens()
    expect((await send(connectionId, generation, h.counter().beforeSend)).kind).toBe('succeeded')
  })

  test('a refused refresh with no newer tokens stored still marks the connection needs_reauth', async () => {
    const { connectionId, generation } = await connected()
    h.fake.switches.rotateRefreshTokens = true
    h.fake.expireAccessTokens()
    // The stored refresh token is used once outside tool-permit, so Google revokes it.
    const stored = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    const outside = await fetch(`${h.fake.baseUrl}/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: stored!.value.tokens.refresh_token!,
        client_id: h.fake.clientId,
        client_secret: h.fake.clientSecret,
      }),
    })
    expect(outside.status).toBe(200)
    await outside.text()
    const outcome = await send(connectionId, generation, h.counter().beforeSend)
    expect(outcome).toEqual({ kind: 'failed', error: 'needs_reauth', needsReauth: true })
    expect((await connectionRow(h, connectionId)).status).toBe('needs_reauth')
  })
})

describe('refresh', () => {
  test('an expired access token is refreshed and the call goes through once', async () => {
    const { connectionId, generation, tokens } = await connected()
    h.fake.expireAccessTokens()
    const counter = h.counter()
    const outcome = await send(connectionId, generation, counter.beforeSend)
    expect(outcome.kind).toBe('succeeded')
    expect(h.fake.sentMail).toHaveLength(1)
    // Two tools/call only because the first got a 401; each had its own beforeSend.
    const [first, second] = h.fake.toolCalls()
    expect(h.fake.toolCalls()).toHaveLength(2)
    expect(counter.calls()).toBe(2)
    expect(bearerOf(first!)).toBe(tokens.access_token)
    const stored = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    expect(stored!.value.tokens.access_token).toBe(bearerOf(second!))
    expect(stored!.generation).toBe(generation)
    // The refresh went to the token endpoint, with our client.
    const refresh = h.fake.requests.filter((request) => (request.body as { grant_type?: string } | null)?.grant_type === 'refresh_token')
    expect(refresh).toHaveLength(1)
  })

  test('a refresh without a new refresh token keeps the old one', async () => {
    const { connectionId, generation, tokens } = await connected()
    h.fake.expireAccessTokens()
    await send(connectionId, generation, h.counter().beforeSend)
    const stored = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    expect(stored!.value.tokens.access_token).not.toBe(tokens.access_token)
    expect(stored!.value.tokens.refresh_token).toBe(tokens.refresh_token)
  })

  test('a refused refresh sets needs_reauth and the outcome is failed, after one tools/call', async () => {
    const { connectionId, generation } = await connected()
    const before = await policyVersion(h)
    h.fake.expireAccessTokens()
    h.fake.switches.refresh = 'invalid_grant'
    const counter = h.counter()
    const outcome = await send(connectionId, generation, counter.beforeSend)
    expect(outcome).toEqual({ kind: 'failed', error: 'needs_reauth', needsReauth: true })
    expect(h.fake.toolCalls()).toHaveLength(1)
    expect(counter.calls()).toBe(1)
    expect(h.fake.sentMail).toHaveLength(0)
    expect((await connectionRow(h, connectionId)).status).toBe('needs_reauth')
    expect(await policyVersion(h)).toBeGreaterThan(before)
    // No sign-in was started behind the owner's back.
    expect(h.fake.authorizations).toHaveLength(0)
    // And the next call sends nothing at all.
    const next = await send(connectionId, generation, h.counter().beforeSend)
    expect(next).toEqual({ kind: 'failed', error: 'not_connected' })
    expect(h.fake.toolCalls()).toHaveLength(1)
  })

  test('five calls refreshing at once against a refused refresh: needs_reauth, all failed, no wait for a pool connection', async () => {
    // The pool has 5 connections. The call that holds the refresh lock keeps
    // its transaction's connection while Google answers; the four others each
    // hold one while they wait for the lock. Whatever the holder reads after
    // the refusal must go through its own transaction, or it waits for a
    // sixth connection until the pool gives up (10 s).
    const { connectionId, generation } = await connected()
    h.fake.expireAccessTokens()
    h.fake.switches.refresh = 'invalid_grant'
    const release = h.fake.holdRefresh()
    // The test's own connection, so that watching the waiters takes none of the pool's.
    const watcher = new pg.Pool({ connectionString: h.db.url, max: 1 })
    try {
      const started = Date.now()
      const pending = Array.from({ length: 5 }, () => send(connectionId, generation, h.counter().beforeSend))
      await waitFor(() => refreshRequests().length === 1 && h.fake.toolCalls().length === 5)
      await waitForLockWaiters(watcher, 4)
      release()
      const outcomes = await Promise.all(pending)
      expect(outcomes.map((outcome) => outcome.kind)).toEqual(['failed', 'failed', 'failed', 'failed', 'failed'])
      expect(outcomes).toContainEqual({ kind: 'failed', error: 'needs_reauth', needsReauth: true })
      expect((await connectionRow(h, connectionId)).status).toBe('needs_reauth')
      expect(h.fake.sentMail).toHaveLength(0)
      expect(Date.now() - started).toBeLessThan(5_000)
    } finally {
      release()
      await watcher.end()
    }
  })

  test('a refresh token is sent once: HTTP 421 from the token endpoint fails the call, nothing is resent', async () => {
    const { connectionId, generation } = await connected()
    h.fake.expireAccessTokens()
    h.fake.switches.refresh = 'status_421'
    const outcome = await send(connectionId, generation, h.counter().beforeSend)
    expect(outcome.kind).toBe('failed')
    const refreshes = h.fake.requests.filter((request) => (request.body as { grant_type?: string } | null)?.grant_type === 'refresh_token')
    expect(refreshes).toHaveLength(1)
    expect(h.fake.toolCalls()).toHaveLength(1)
    expect(h.fake.sentMail).toHaveLength(0)
  })

  test.each(['invalid_grant', 'malformed_error', 'not_json'] as const)(
    'a token endpoint that answers %s: the provider\'s text reaches neither the log nor the console',
    async (refresh) => {
      const { connectionId, generation } = await connected()
      h.fake.expireAccessTokens()
      h.fake.switches.refresh = refresh
      const outcome = await send(connectionId, generation, h.counter().beforeSend)
      expect(outcome.kind).toBe('failed')
      expect(h.fake.sentMail).toHaveLength(0)
      // Checked here and not only at the end, so a failure names this case.
      expectCleanLog(h)
    },
  )

  test('a token answer longer than 64 KiB is refused: the call fails after one tools/call', async () => {
    const { connectionId, generation } = await connected()
    h.fake.expireAccessTokens()
    h.fake.switches.refresh = 'oversized'
    const outcome = await send(connectionId, generation, h.counter().beforeSend)
    expect(outcome.kind).toBe('failed')
    expect(h.fake.toolCalls()).toHaveLength(1)
    expect(h.fake.sentMail).toHaveLength(0)
    expect((await connectionRow(h, connectionId)).status).toBe('connected')
  })

  test('a token endpoint that trickles is given up at the deadline, which covers the body', async () => {
    const { connectionId, generation } = await connected()
    h.fake.expireAccessTokens()
    h.fake.switches.refresh = 'trickle'
    const started = Date.now()
    const outcome = await send(connectionId, generation, h.counter().beforeSend)
    const took = Date.now() - started
    expect(outcome.kind).toBe('failed')
    // A byte every 100 ms keeps the idle timer quiet; only the 5 s deadline ends it.
    expect(took).toBeGreaterThanOrEqual(4_500)
    expect(took).toBeLessThan(10_000)
    expect(h.fake.toolCalls()).toHaveLength(1)
    expect(h.fake.sentMail).toHaveLength(0)
  })

  test('a refused refresh does not mark a newer sign-in needs_reauth', async () => {
    const { connectionId, generation } = await connected()
    h.fake.expireAccessTokens()
    h.fake.switches.refresh = 'invalid_grant'
    const release = h.fake.holdRefresh()
    const pending = send(connectionId, generation, h.counter().beforeSend)
    await waitFor(() => h.fake.requests.some((request) => (request.body as { grant_type?: string } | null)?.grant_type === 'refresh_token'))
    h.fake.switches.refresh = 'normal'
    await h.connect(connectionId) // generation + 1
    h.fake.switches.refresh = 'invalid_grant'
    release()
    expect((await pending).kind).toBe('failed')
    expect(await connectionRow(h, connectionId)).toMatchObject({ status: 'connected', generation: generation + 1 })
  })

  test('a refresh that finishes after a new sign-in does not overwrite it, and its token is not used', async () => {
    const { connectionId, generation } = await connected()
    h.fake.expireAccessTokens()
    const release = h.fake.holdRefresh()
    const counter = h.counter()
    const pending = send(connectionId, generation, counter.beforeSend)
    await waitFor(() => h.fake.requests.some((request) => (request.body as { grant_type?: string } | null)?.grant_type === 'refresh_token'))
    await h.connect(connectionId)
    const afterSignIn = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    expect(afterSignIn!.generation).toBe(generation + 1)
    h.fake.requests.length = 0
    release()
    // The first request was refused with 401 and the second never left.
    expect(await pending).toEqual({ kind: 'failed', error: 'token_not_saved' })
    expect(counter.calls()).toBe(1)
    expect(h.fake.toolCalls()).toHaveLength(0)
    expect(h.fake.sentMail).toHaveLength(0)
    const final = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    expect(final).toEqual(afterSignIn)
  })

  test('a forget during the refresh: the refreshed token is not used, nothing more is sent', async () => {
    const { connectionId, generation } = await connected()
    h.fake.expireAccessTokens()
    const release = h.fake.holdRefresh()
    const pending = send(connectionId, generation, h.counter().beforeSend)
    await waitFor(() => h.fake.requests.some((request) => (request.body as { grant_type?: string } | null)?.grant_type === 'refresh_token'))
    await h.executor.forget('alice', connectionId)
    h.fake.requests.length = 0
    release()
    expect(await pending).toEqual({ kind: 'failed', error: 'token_not_saved' })
    expect(h.fake.toolCalls()).toHaveLength(0)
    expect(h.fake.sentMail).toHaveLength(0)
  })

  test('a forget that lands just before a request stops it, also after the refresh was saved', async () => {
    const { connectionId, generation } = await connected()
    h.fake.expireAccessTokens()
    // A pool that runs the forget right before the check that precedes the
    // second request: the moment between a saved refresh and the send.
    let checks = 0
    const pool = new Proxy(h.db.pool, {
      get(target, name) {
        if (name !== 'query') return Reflect.get(target, name, target)
        return async (text: unknown, values?: unknown[]) => {
          if (typeof text === 'string' && /JOIN connections c ON/.test(text) && ++checks === 2) {
            await h.executor.forget('alice', connectionId)
          }
          return target.query(text as string, values)
        }
      },
    })
    const ctx = { ...createExecuteContext({ config: h.config.shared, pool: h.db.pool, log: createLogger(() => {}) }, h.config.execute), pool }
    const counter = h.counter()
    const outcome = await callTool(ctx, {
      profile: 'alice',
      connectionId,
      generation,
      tool: 'send_message',
      arguments: h.mailArgs(),
      beforeSend: counter.beforeSend,
    })
    expect(checks).toBe(2)
    expect(outcome).toEqual({ kind: 'failed', error: 'generation_changed' })
    expect(counter.calls()).toBe(1)
    expect(h.fake.toolCalls()).toHaveLength(1)
    expect(h.fake.sentMail).toHaveLength(0)
  })
})

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
