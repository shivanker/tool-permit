// Guarantee 16: a token goes only to its connection's origin, never across a
// redirect, and a sealed secret does not open under another connection's id
// or generation. A second listener, on another origin, proves that nothing
// reaches it.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { associatedData, open, SealError } from '../../src/core/seal.ts'
import { ConnectError } from '../../src/core/types.ts'
import { createGuardedFetch, NotSentError, RedirectRefusedError } from '../../src/execute/fetch.ts'
import { googleEndpoints } from '../../src/execute/google.ts'
import { readTokens } from '../../src/execute/vault.ts'
import { type Recorder, startRecorder } from '../fake-google/recorder.ts'
import { connectionRow, expectCleanLog, type Harness, secretRow, startHarness } from './harness.ts'

let h: Harness
let other: Recorder

beforeAll(async () => {
  h = await startHarness()
  other = await startRecorder()
})
afterAll(async () => {
  expectCleanLog(h)
  await other.stop()
  await h.stop()
})
beforeEach(() => {
  h.fake.reset()
  h.fake.switches.redirectTo = other.baseUrl
  other.requests.length = 0
})

describe('redirects', () => {
  test('a redirect from the MCP endpoint to another origin is not followed, and no token reaches that origin', async () => {
    const connectionId = await h.createConnection()
    await h.connect(connectionId)
    h.fake.switches.toolCall = 'redirect'
    h.fake.switches.confirmationRounds = 0
    const outcome = await h.executor.callTool({
      profile: 'alice',
      connectionId,
      generation: 1,
      tool: 'send_message',
      arguments: h.mailArgs(),
      beforeSend: h.counter().beforeSend,
    })
    expect(outcome).toEqual({ kind: 'unknown', error: 'redirect' })
    expect(h.fake.toolCalls()).toHaveLength(1)
    expect(other.requests).toEqual([])
  })

  test('a redirect from the token endpoint is not followed: the code and the client secret do not reach the other origin', async () => {
    const connectionId = await h.createConnection()
    h.fake.switches.codeExchange = 'redirect'
    await expect(h.connect(connectionId)).rejects.toBeInstanceOf(ConnectError)
    expect(other.requests).toEqual([])
    expect((await connectionRow(h, connectionId)).status).toBe('new')
  })
})

describe('the guarded fetch', () => {
  const endpoints = googleEndpoints(null)
  const guard = (beforeSend?: () => Promise<boolean>) =>
    createGuardedFetch({ connectionUrl: 'https://gmailmcp.googleapis.com/mcp/v1', endpoints, beforeSend })
  const reason = async (promise: Promise<unknown>) => {
    try {
      await promise
    } catch (error) {
      if (error instanceof NotSentError) return error.reason
      throw error
    }
    return 'sent'
  }

  test('throws before sending when a bearer token would go anywhere but the connection\'s origin', async () => {
    const { fetch } = guard()
    const headers = { authorization: 'Bearer ya29.secret' }
    expect(await reason(fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers, body: 'x=1' }))).toBe('policy_bearer_origin')
    expect(await reason(fetch('https://accounts.google.com/.well-known/openid-configuration', { headers }))).toBe('policy_bearer_origin')
  })

  test('refuses other origins, plain http, credentials in the URL and Request objects, before sending', async () => {
    const { fetch } = guard()
    expect(await reason(fetch(`${other.baseUrl}/x`))).toBe('policy_not_https')
    expect(await reason(fetch('https://attacker.example/x'))).toBe('policy_origin')
    expect(await reason(fetch('https://www.googleapis.com/gmail/v1/users/me/messages'))).toBe('policy_origin')
    expect(await reason(fetch('http://gmailmcp.googleapis.com/mcp/v1'))).toBe('policy_not_https')
    expect(await reason(fetch('https://user:pass@gmailmcp.googleapis.com/mcp/v1'))).toBe('policy_credentials_in_url')
    expect(await reason(fetch(new Request('https://gmailmcp.googleapis.com/mcp/v1')))).toBe('policy_request_object')
  })

  test('a tools/call needs the fence, and a POST to the MCP endpoint must be JSON text', async () => {
    const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })
    expect(await reason(guard().fetch('https://gmailmcp.googleapis.com/mcp/v1', { method: 'POST', body: call }))).toBe('no_dispatch_fence')
    const refuse = guard(async () => false).fetch
    expect(await reason(refuse('https://gmailmcp.googleapis.com/mcp/v1', { method: 'POST', body: call }))).toBe('not_dispatched')
    expect(await reason(refuse('https://gmailmcp.googleapis.com/mcp/v1', { method: 'POST', body: new URLSearchParams() }))).toBe('policy_body')
    expect(await reason(refuse('https://gmailmcp.googleapis.com/other', { method: 'POST', body: call }))).toBe('policy_path')
  })

  test('in tests, plain http is allowed for the fake Google\'s origin only, and a redirect there throws', async () => {
    const recorderGuard = createGuardedFetch({
      connectionUrl: `${other.baseUrl}/mcp/v1`,
      endpoints: googleEndpoints(other.baseUrl),
    })
    const response = await recorderGuard.fetch(`${other.baseUrl}/ok`)
    expect(response.status).toBe(200)
    // The fake's authorize page answers 302 to the redirect_uri, here the recorder.
    const fakeGuard = createGuardedFetch({ connectionUrl: h.fake.mcpUrl, endpoints: googleEndpoints(h.fake.baseUrl) })
    const authorize = new URL(`${h.fake.baseUrl}/o/oauth2/v2/auth`)
    authorize.search = new URLSearchParams({
      client_id: h.fake.clientId,
      redirect_uri: other.baseUrl,
      response_type: 'code',
      code_challenge: 'x',
    }).toString()
    await expect(fakeGuard.fetch(authorize)).rejects.toBeInstanceOf(RedirectRefusedError)
    expect(other.requests.map((request) => request.path)).toEqual(['/ok'])
  })

  test('after close, nothing goes out', async () => {
    const closing = createGuardedFetch({ connectionUrl: `${other.baseUrl}/mcp/v1`, endpoints: googleEndpoints(other.baseUrl) })
    closing.close()
    expect(await reason(closing.fetch(`${other.baseUrl}/late`))).toBe('closed')
    expect(other.requests).toEqual([])
  })
})

describe('sealed secrets', () => {
  test('a sealed secret does not open under another connection\'s id or another generation', async () => {
    const first = await h.createConnection()
    const second = await h.createConnection()
    await h.connect(first)
    const row = (await secretRow(h, first))!
    const key = h.config.execute.vaultKey
    expect(() => open(key, row.sealed, associatedData.secret('alice', first, 'oauth_tokens', row.generation))).not.toThrow()
    expect(() => open(key, row.sealed, associatedData.secret('alice', second, 'oauth_tokens', row.generation))).toThrow(SealError)
    expect(() => open(key, row.sealed, associatedData.secret('alice', first, 'oauth_tokens', row.generation + 1))).toThrow(SealError)
    expect(() => open(key, row.sealed, associatedData.secret('bob', first, 'oauth_tokens', row.generation))).toThrow(SealError)
  })

  test('a sealed value copied to another connection\'s row is no token: the call sends nothing', async () => {
    const first = await h.createConnection()
    const second = await h.createConnection()
    await h.connect(first)
    const row = (await secretRow(h, first))!
    await h.db.pool.query(
      `UPDATE connections SET status = 'connected', account_sub = 'x', generation = $2 WHERE id = $1`,
      [second, row.generation],
    )
    await h.db.pool.query(
      `INSERT INTO secrets (connection_id, profile, kind, generation, sealed) VALUES ($1, 'alice', 'oauth_tokens', $2, $3)`,
      [second, row.generation, row.sealed],
    )
    expect(await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', second)).toBeNull()
    h.fake.reset()
    const counter = h.counter()
    const outcome = await h.executor.callTool({
      profile: 'alice',
      connectionId: second,
      generation: row.generation,
      tool: 'send_message',
      arguments: h.mailArgs(),
      beforeSend: counter.beforeSend,
    })
    expect(outcome).toEqual({ kind: 'failed', error: 'no_token' })
    expect(counter.calls()).toBe(0)
    expect(h.fake.toolCalls()).toHaveLength(0)
  })

  test('forget deletes the connection\'s tokens, and a call then sends nothing', async () => {
    const connectionId = await h.createConnection()
    await h.connect(connectionId)
    await h.executor.forget('alice', connectionId)
    expect(await secretRow(h, connectionId)).toBeNull()
    h.fake.reset()
    const outcome = await h.executor.callTool({
      profile: 'alice',
      connectionId,
      generation: 1,
      tool: 'send_message',
      arguments: h.mailArgs(),
      beforeSend: h.counter().beforeSend,
    })
    expect(outcome).toEqual({ kind: 'failed', error: 'no_token' })
    expect(h.fake.toolCalls()).toHaveLength(0)
  })
})
