// Guarantee 16: a token goes only to its connection's origin, never across a
// redirect, and a sealed secret does not open under another connection's id
// or generation. A second listener, on another origin, proves that nothing
// reaches it.

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { associatedData, open, SealError } from '../../src/core/seal.ts'
import { ConnectError } from '../../src/core/types.ts'
import { createGuardedFetch, NotSentError, RedirectRefusedError } from '../../src/execute/fetch.ts'
import { googleEndpoints } from '../../src/execute/google.ts'
import { readTokens } from '../../src/execute/vault.ts'
import { type Recorder, startRecorder } from '../fake-google/recorder.ts'
import { signIn } from '../fake-google/server.ts'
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
    const outcome = await h.callTool({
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

describe('discovery that names other endpoints', () => {
  test.each(['other_token_endpoint', 'other_jwks_uri', 'other_authorization_endpoint'] as const)(
    'a discovery document with %s ends the sign-in, and nothing reaches the other endpoint',
    async (discovery) => {
      const connectionId = await h.createConnection()
      h.fake.switches.discovery = discovery
      await expect(h.connect(connectionId)).rejects.toBeInstanceOf(ConnectError)
      expect(other.requests).toEqual([])
      expect(h.fake.authorizations).toEqual([])
      expect(h.fake.requests.some((request) => request.path === '/token')).toBe(false)
      expect((await connectionRow(h, connectionId)).status).toBe('new')
    },
  )

  test('the finish uses the discovery that was checked at the start: a document changed in between is not read', async () => {
    const connectionId = await h.createConnection()
    const { authorizationUrl } = await h.executor.startConnect('alice', connectionId, 'session-1')
    const query = await signIn(authorizationUrl)
    // Discovery changes between the start and the finish: the finish
    // discovers nothing again (the state is stored), but the pins still hold.
    h.fake.switches.discovery = 'other_token_endpoint'
    await h.executor.finishConnect('alice', 'session-1', query)
    expect(other.requests).toEqual([])
    expect((await connectionRow(h, connectionId)).status).toBe('connected')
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
    expect(await reason(fetch('https://attacker.example/x'))).toBe('policy_endpoint')
    expect(await reason(fetch('https://www.googleapis.com/gmail/v1/users/me/messages'))).toBe('policy_endpoint')
    expect(await reason(fetch('http://gmailmcp.googleapis.com/mcp/v1'))).toBe('policy_not_https')
    expect(await reason(fetch('https://user:pass@gmailmcp.googleapis.com/mcp/v1'))).toBe('policy_credentials_in_url')
    expect(await reason(fetch(new Request('https://gmailmcp.googleapis.com/mcp/v1')))).toBe('policy_request_object')
  })

  test('a tools/call needs the fence, and a POST to the MCP endpoint must be JSON text', async () => {
    const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })
    const json = { 'content-type': 'application/json' }
    const mcp = 'https://gmailmcp.googleapis.com/mcp/v1'
    expect(await reason(guard().fetch(mcp, { method: 'POST', headers: json, body: call }))).toBe('no_dispatch_fence')
    const refuse = guard(async () => false).fetch
    expect(await reason(refuse(mcp, { method: 'POST', headers: json, body: call }))).toBe('not_dispatched')
    expect(await reason(refuse(mcp, { method: 'POST', headers: json }))).toBe('policy_body')
    expect(await reason(refuse(mcp, { method: 'POST', headers: json, body: new Blob(['{}']) }))).toBe('policy_body')
    expect(await reason(refuse(mcp, { method: 'POST', headers: json, body: new URLSearchParams() }))).toBe('policy_body')
    expect(await reason(refuse(mcp, { method: 'POST', body: new URLSearchParams() }))).toBe('policy_credentials_endpoint')
    // One content type: JSON. A call sent as another type is not let past the fence.
    expect(await reason(refuse(mcp, { method: 'POST', body: call }))).toBe('policy_body')
    expect(await reason(refuse(mcp, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: call }))).toBe('policy_body')
    // One method: POST.
    expect(await reason(refuse(mcp, { method: 'PUT', headers: json, body: call }))).toBe('policy_method')
    expect(await reason(refuse(mcp))).toBe('policy_method')
    expect(await reason(refuse('https://gmailmcp.googleapis.com/other', { method: 'POST', headers: json, body: call }))).toBe('policy_endpoint')
  })

  test('in tests, plain http is allowed for the fake Google\'s origin only, and a redirect there throws', async () => {
    const recorderGuard = createGuardedFetch({
      connectionUrl: `${other.baseUrl}/mcp/v1`,
      endpoints: googleEndpoints(other.baseUrl),
    })
    const response = await recorderGuard.fetch(`${other.baseUrl}/.well-known/openid-configuration`)
    expect(response.status).toBe(200)
    await response.text()
    // A server on the test origin that redirects to the recorder.
    const redirecting = createServer((_req, res) => {
      res.writeHead(302, { location: `${other.baseUrl}/stolen` })
      res.end()
    })
    await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve))
    try {
      const base = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`
      const redirectGuard = createGuardedFetch({ connectionUrl: `${base}/mcp/v1`, endpoints: googleEndpoints(base) })
      await expect(redirectGuard.fetch(`${base}/.well-known/oauth-protected-resource/mcp/v1`)).rejects.toBeInstanceOf(RedirectRefusedError)
    } finally {
      await new Promise((resolve) => redirecting.close(resolve))
    }
    expect(other.requests.map((request) => request.path)).toEqual(['/.well-known/openid-configuration'])
  })

  // The rules about where credentials may go. Production endpoints, so that
  // each request must be refused before it is sent: tests never reach Google.
  const basic = { authorization: `Basic ${Buffer.from('client:secret').toString('base64')}` }
  const refreshForm = () => new URLSearchParams({ grant_type: 'refresh_token', refresh_token: '1//secret' })

  test('client authentication goes to the exact token endpoint by POST, and nowhere else', async () => {
    const { fetch } = guard()
    const post = (url: string) => fetch(url, { method: 'POST', headers: basic, body: refreshForm() })
    expect(await reason(post('https://accounts.google.com/.well-known/openid-configuration'))).toBe('policy_credentials_endpoint')
    expect(await reason(post('https://accounts.google.com/token'))).toBe('policy_endpoint')
    expect(await reason(post('https://oauth2.googleapis.com/token/'))).toBe('policy_endpoint')
    expect(await reason(post('https://oauth2.googleapis.com/revoke'))).toBe('policy_endpoint')
    expect(await reason(post('https://www.googleapis.com/oauth2/v3/certs'))).toBe('policy_credentials_endpoint')
    // The tool server's origin, the MCP endpoint itself included, never gets the client's credentials.
    expect(await reason(post('https://gmailmcp.googleapis.com/mcp/v1'))).toBe('policy_credentials_endpoint')
    expect(await reason(post('https://gmailmcp.googleapis.com/token'))).toBe('policy_endpoint')
    // Not by GET either, and not with the credentials in the query.
    expect(await reason(fetch('https://oauth2.googleapis.com/token', { headers: basic }))).toBe('policy_method')
    expect(await reason(fetch('https://oauth2.googleapis.com/token?refresh_token=1%2F%2Fsecret'))).toBe('policy_query')
  })

  test('a form (a code, a verifier, a refresh token) goes only to the token endpoint, and it gets nothing but a form by POST', async () => {
    const { fetch } = guard()
    const form = (url: string) => fetch(url, { method: 'POST', body: refreshForm() })
    expect(await reason(form('https://accounts.google.com/.well-known/openid-configuration'))).toBe('policy_credentials_endpoint')
    expect(await reason(form('https://www.googleapis.com/oauth2/v3/certs'))).toBe('policy_credentials_endpoint')
    expect(await reason(form('https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1'))).toBe(
      'policy_credentials_endpoint',
    )
    expect(await reason(fetch('https://oauth2.googleapis.com/token'))).toBe('policy_method')
    expect(await reason(fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: '{"refresh_token":"x"}' }))).toBe('policy_body')
    const asJson = { 'content-type': 'application/json' }
    expect(await reason(fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: asJson, body: '{"refresh_token":"x"}' }))).toBe(
      'policy_body',
    )
  })

  test('a form written as a string is held to the same rule as URLSearchParams: the token endpoint only', async () => {
    const { fetch } = guard()
    const form = { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' }
    const text = 'grant_type=refresh_token&refresh_token=1%2F%2Fsecret'
    for (const url of [
      'https://gmailmcp.googleapis.com/mcp/v1',
      'https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1',
      'https://accounts.google.com/.well-known/openid-configuration',
      'https://www.googleapis.com/oauth2/v3/certs',
    ]) {
      expect(await reason(fetch(url, { method: 'POST', headers: form, body: text }))).toBe('policy_credentials_endpoint')
      // The media type is compared without case or parameters.
      expect(await reason(fetch(url, { method: 'POST', headers: { 'content-type': 'Application/X-WWW-Form-Urlencoded' }, body: text }))).toBe(
        'policy_credentials_endpoint',
      )
    }
  })

  test('discovery and the key list are plain GETs of the exact URLs, without credentials', async () => {
    const { fetch } = guard()
    for (const url of ['https://accounts.google.com/.well-known/openid-configuration', 'https://www.googleapis.com/oauth2/v3/certs']) {
      expect(await reason(fetch(url, { headers: basic }))).toBe('policy_credentials_endpoint')
      expect(await reason(fetch(url, { headers: { authorization: 'Bearer ya29.secret' } }))).toBe('policy_bearer_origin')
      expect(await reason(fetch(url, { method: 'POST', body: 'x' }))).toBe('policy_method')
      expect(await reason(fetch(url, { headers: { 'content-type': 'application/json' } }))).toBe('policy_body')
      expect(await reason(fetch(`${url}?x=1`))).toBe('policy_query')
    }
    expect(await reason(fetch('https://www.googleapis.com/oauth2/v1/certs'))).toBe('policy_endpoint')
    expect(await reason(fetch('https://accounts.google.com/o/oauth2/v2/auth'))).toBe('policy_endpoint')
    // The tool server's origin serves only its MCP endpoint and its metadata.
    expect(await reason(fetch('https://gmailmcp.googleapis.com/.well-known/openid-configuration'))).toBe('policy_endpoint')
  })

  test('the access token goes to the connection\'s URL only, not to other paths of its origin', async () => {
    const { fetch } = guard()
    const headers = { authorization: 'Bearer ya29.secret' }
    expect(await reason(fetch('https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1', { headers }))).toBe(
      'policy_bearer_origin',
    )
    expect(await reason(fetch('https://gmailmcp.googleapis.com/mcp/v2', { method: 'POST', headers, body: '{}' }))).toBe('policy_endpoint')
  })

  test('with the fake\'s endpoints, a token request to the pinned token endpoint goes out', async () => {
    const fakeGuard = createGuardedFetch({ connectionUrl: h.fake.mcpUrl, endpoints: googleEndpoints(h.fake.baseUrl) })
    const response = await fakeGuard.fetch(`${h.fake.baseUrl}/token`, { method: 'POST', headers: basic, body: refreshForm() })
    expect(response.status).toBe(401)
    await response.text()
    expect(h.fake.requests.map((request) => request.path)).toEqual(['/token'])
  })

  test('a form written as a string goes to the pinned token endpoint like any other', async () => {
    const fakeGuard = createGuardedFetch({ connectionUrl: h.fake.mcpUrl, endpoints: googleEndpoints(h.fake.baseUrl) })
    const response = await fakeGuard.fetch(`${h.fake.baseUrl}/token`, {
      method: 'POST',
      headers: { ...basic, 'content-type': 'application/x-www-form-urlencoded' },
      body: refreshForm().toString(),
    })
    expect(response.status).toBe(401)
    await response.text()
    expect(h.fake.requests.map((request) => request.path)).toEqual(['/token'])
  })

  test('with the fake\'s endpoints, a form written as a string to the tool server\'s origin is refused, and nothing reaches it', async () => {
    const fakeGuard = createGuardedFetch({ connectionUrl: h.fake.mcpUrl, endpoints: googleEndpoints(h.fake.baseUrl) })
    const form = { 'content-type': 'application/x-www-form-urlencoded' }
    for (const path of ['/.well-known/oauth-protected-resource/mcp/v1', '/mcp/v1']) {
      expect(await reason(fakeGuard.fetch(`${h.fake.baseUrl}${path}`, { method: 'POST', headers: form, body: refreshForm().toString() }))).toBe(
        'policy_credentials_endpoint',
      )
    }
    expect(h.fake.requests).toEqual([])
  })

  test('Host, Cookie, Proxy-* and connection headers that a caller supplies are not sent: Node derives Host from the URL', async () => {
    const fakeGuard = createGuardedFetch({ connectionUrl: h.fake.mcpUrl, endpoints: googleEndpoints(h.fake.baseUrl) })
    const response = await fakeGuard.fetch(`${h.fake.baseUrl}/.well-known/openid-configuration`, {
      headers: {
        host: 'accounts.google.com',
        cookie: 'SID=stolen',
        'proxy-authorization': 'Basic eDp5',
        'proxy-connection': 'keep-alive',
        connection: 'upgrade',
        upgrade: 'websocket',
        'x-kept': 'yes',
      },
    })
    expect(response.status).toBe(200)
    await response.text()
    const [request] = h.fake.requests
    expect(request!.headers.host).toBe(new URL(h.fake.baseUrl).host)
    expect(request!.headers['x-kept']).toBe('yes')
    for (const name of ['cookie', 'proxy-authorization', 'proxy-connection', 'upgrade']) expect(request!.headers[name]).toBeUndefined()
    expect(request!.headers.connection).toBe('close')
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
    const outcome = await h.callTool({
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
    // The generation moved on with it, so a run that read the tokens before is refused at its mark.
    expect((await connectionRow(h, connectionId)).generation).toBe(2)
    h.fake.reset()
    const outcome = await h.callTool({
      profile: 'alice',
      connectionId,
      generation: 1,
      tool: 'send_message',
      arguments: h.mailArgs(),
      beforeSend: h.counter().beforeSend,
    })
    expect(outcome).toEqual({ kind: 'failed', error: 'generation_changed' })
    expect(h.fake.toolCalls()).toHaveLength(0)
  })
})
