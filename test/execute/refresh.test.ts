// Refreshing the access token: the SDK refreshes after a 401, the vault saves
// the new tokens under the same generation only, and a refused refresh asks
// for a new sign-in. See docs/design.md, "Connecting Google", "Refresh".

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { readTokens } from '../../src/execute/vault.ts'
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

  test('a refresh that finishes after a new sign-in does not overwrite it', async () => {
    const { connectionId, generation } = await connected()
    h.fake.expireAccessTokens()
    const release = h.fake.holdRefresh()
    const pending = send(connectionId, generation, h.counter().beforeSend)
    await waitFor(() => h.fake.requests.some((request) => (request.body as { grant_type?: string } | null)?.grant_type === 'refresh_token'))
    await h.connect(connectionId)
    const afterSignIn = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    expect(afterSignIn!.generation).toBe(generation + 1)
    release()
    await pending
    const final = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    expect(final).toEqual(afterSignIn)
  })
})

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
