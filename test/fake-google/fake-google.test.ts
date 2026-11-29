// Pins the fake Google's wire shapes to Google's documentation, so that the
// execute module's tests are tests against Google and not against our own
// guess. The JSON in the expectations is from
// https://developers.google.com/workspace/guides/mcp-elicitation.

import { createHash } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { type FakeGoogle, signIn, startFakeGoogle } from './server.ts'

let fake: FakeGoogle
const REDIRECT_URI = 'http://localhost:7400/oauth/callback'

beforeAll(async () => {
  fake = await startFakeGoogle({ redirectUris: [REDIRECT_URI] })
})
afterAll(async () => {
  await fake.stop()
})
beforeEach(() => {
  fake.reset()
})

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'Cymbal Agent', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
}
const ARGS = { to: ['dana@example.com'], subject: 'Architecture Review', body: 'See you at ten.' }

let nextId = 1
async function rpc(method: string, params: Record<string, unknown>, token: string | null, meta: Record<string, unknown> = META) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': '2026-07-28',
  }
  if (token !== null) headers.authorization = `Bearer ${token}`
  const response = await fetch(fake.mcpUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params: { ...params, _meta: meta } }),
  })
  const text = await response.text()
  return { status: response.status, headers: response.headers, body: text === '' ? null : (JSON.parse(text) as Record<string, any>) }
}

/** Signs in through the fake's OAuth endpoints the way a client would, and returns the token answer. */
async function tokens(options: { offline?: boolean; scope?: string } = {}) {
  const verifier = 'v'.repeat(64)
  const url = new URL(`${fake.baseUrl}/o/oauth2/v2/auth`)
  url.search = new URLSearchParams({
    client_id: fake.clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: options.scope ?? 'https://www.googleapis.com/auth/gmail.send openid email',
    state: 'state-1',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    ...(options.offline === false ? {} : { access_type: 'offline' }),
    prompt: 'consent',
  }).toString()
  const query = await signIn(url.toString())
  const response = await fetch(`${fake.baseUrl}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: query.get('code')!,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      client_id: fake.clientId,
      client_secret: fake.clientSecret,
    }),
  })
  return { status: response.status, body: (await response.json()) as Record<string, string>, query }
}

describe('the MCP endpoint', () => {
  test('is POST only: GET is 405', async () => {
    const response = await fetch(fake.mcpUrl)
    expect(response.status).toBe(405)
  })

  test('answers tools/list without a token, with Google\'s send_message schema and annotations, and reply and forward', async () => {
    const { status, body } = await rpc('tools/list', {}, null)
    expect(status).toBe(200)
    expect(body!.result.resultType).toBe('complete')
    const tools = body!.result.tools as { name: string; inputSchema: { properties: object }; annotations: object }[]
    expect(tools.map((tool) => tool.name)).toEqual(['send_message', 'reply', 'forward'])
    expect(Object.keys(tools[0]!.inputSchema.properties).sort()).toEqual(
      ['attachments', 'bcc', 'body', 'cc', 'draftId', 'htmlBody', 'includeSignature', 'replyThreadId', 'replyToMessageId', 'subject', 'to'],
    )
    expect(tools[0]!.annotations).toEqual({
      title: 'Send message',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    })
  })

  test('refuses tools/call without a token, with an unknown token, and with an expired one (401)', async () => {
    expect((await rpc('tools/call', { name: 'send_message', arguments: ARGS }, null)).status).toBe(401)
    expect((await rpc('tools/call', { name: 'send_message', arguments: ARGS }, 'ya29.unknown')).status).toBe(401)
    const { body } = await tokens()
    fake.expireAccessTokens()
    const expired = await rpc('tools/call', { name: 'send_message', arguments: ARGS }, body.access_token!)
    expect(expired.status).toBe(401)
    expect(expired.headers.get('www-authenticate')).toMatch(/^Bearer /)
    expect(fake.sentMail).toEqual([])
  })

  test('refuses a request of another protocol version with -32022', async () => {
    const { status, body } = await rpc('tools/list', {}, null, { ...META, 'io.modelcontextprotocol/protocolVersion': '2025-11-25' })
    expect(status).toBe(400)
    expect(body!.error.code).toBe(-32022)
  })
})

describe('the confirmation flow, as in Google\'s guide', () => {
  test('a first send_message answers input_required with one approval_choice form and a requestState', async () => {
    const { body: token } = await tokens()
    const { status, body } = await rpc('tools/call', { name: 'send_message', arguments: ARGS }, token.access_token!)
    expect(status).toBe(200)
    expect(body!.result).toEqual({
      resultType: 'input_required',
      inputRequests: {
        approval_choice: {
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: expect.stringContaining('dana@example.com'),
            requestedSchema: {
              type: 'object',
              required: ['approval_choice'],
              properties: {
                approval_choice: {
                  type: 'string',
                  title: 'Allow Cymbal Agent to use send_message for these recipients?',
                  enum: ['ALLOW_ONCE', 'ALLOW_AUDIENCE_ALWAYS', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'],
                  enumNames: ['Allow once', 'Always allow for these recipients', 'Always allow this tool', "Don't allow"],
                },
              },
            },
          },
        },
      },
      requestState: expect.any(String),
      _meta: expect.any(Object),
    })
    const state = JSON.parse(body!.result.requestState as string)
    expect(Object.keys(state)).toEqual(['elicitationId', 'requestBinding'])
    expect(fake.sentMail).toEqual([])
  })

  const retry = (args: object, requestState: unknown, response: object, token: string) =>
    rpc('tools/call', { name: 'send_message', arguments: args, requestState, inputResponses: { approval_choice: response } }, token)

  test('the retry with ALLOW_ONCE, the same arguments and the same requestState sends', async () => {
    const { body: token } = await tokens()
    const first = await rpc('tools/call', { name: 'send_message', arguments: ARGS }, token.access_token!)
    const { body } = await retry(ARGS, first.body!.result.requestState, { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } }, token.access_token!)
    expect(body!.result.resultType).toBe('complete')
    expect(body!.result.isError).toBeUndefined()
    expect(fake.sentMail).toEqual([{ tool: 'send_message', sub: fake.accounts[0]!.sub, email: 'owner@example.com', arguments: ARGS }])
    expect(fake.standingApprovals).toEqual([])
  })

  test('a changed argument, a made-up requestState, or a reused one does not send', async () => {
    const { body: token } = await tokens()
    const access = token.access_token!
    const allow = { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } }
    const first = await rpc('tools/call', { name: 'send_message', arguments: ARGS }, access)
    const changed = await retry({ ...ARGS, subject: 'Changed' }, first.body!.result.requestState, allow, access)
    expect(changed.body!.error.code).toBe(-32602)
    // That challenge is spent now; a fresh one for the made-up and reuse cases.
    const second = await rpc('tools/call', { name: 'send_message', arguments: ARGS }, access)
    const madeUp = await retry(ARGS, '{"elicitationId":"x","requestBinding":"y"}', allow, access)
    expect(madeUp.body!.error.code).toBe(-32602)
    const ok = await retry(ARGS, second.body!.result.requestState, allow, access)
    expect(ok.body!.result.resultType).toBe('complete')
    const reused = await retry(ARGS, second.body!.result.requestState, allow, access)
    expect(reused.body!.error.code).toBe(-32602)
    expect(fake.sentMail).toHaveLength(1)
  })

  test.each([
    ['DENY_ONCE', { action: 'accept', content: { approval_choice: 'DENY_ONCE' } }],
    ['decline', { action: 'decline' }],
    ['cancel', { action: 'cancel' }],
  ])('%s answers the documented UserDeniedAction error result', async (_name, response) => {
    const { body: token } = await tokens()
    const first = await rpc('tools/call', { name: 'send_message', arguments: ARGS }, token.access_token!)
    const { body } = await retry(ARGS, first.body!.result.requestState, response, token.access_token!)
    const { _meta: meta, ...result } = body!.result
    expect(result).toEqual({
      resultType: 'complete',
      isError: true,
      content: [{ type: 'text', text: 'Action canceled. The user declined the confirmation request.' }],
    })
    expect(meta['google.com/error']).toEqual({
      code: 400,
      message: 'Action canceled. The user declined the confirmation request.',
      status: 'FAILED_PRECONDITION',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'UserDeniedAction', domain: 'mcp.googleapis.com' }],
    })
    expect(fake.sentMail).toEqual([])
  })

  test('a client that did not declare form elicitation gets -32021 with the documented body', async () => {
    const { body: token } = await tokens()
    const meta = { ...META, 'io.modelcontextprotocol/clientCapabilities': {} }
    const { status, body } = await rpc('tools/call', { name: 'send_message', arguments: ARGS }, token.access_token!, meta)
    expect(status).toBe(400)
    expect(body!.error).toEqual({
      code: -32021,
      message:
        'Action could not be completed. This action requires user confirmation, which this client does not support. ' +
        'Use a client that supports form elicitation to perform this action.',
      data: { requiredCapabilities: { elicitation: { form: {} } } },
    })
  })

  test('a client that declares elicitation without form support gets -32021 too', async () => {
    const { body: token } = await tokens()
    for (const elicitation of [{}, { url: {} }, { form: true }]) {
      const meta = { ...META, 'io.modelcontextprotocol/clientCapabilities': { elicitation } }
      const { status, body } = await rpc('tools/call', { name: 'send_message', arguments: ARGS }, token.access_token!, meta)
      expect(status).toBe(400)
      expect(body!.error.code).toBe(-32021)
    }
    expect(fake.sentMail).toEqual([])
  })

  test('an "always" choice is recorded as a standing approval, and the next call needs no form', async () => {
    const { body: token } = await tokens()
    const first = await rpc('tools/call', { name: 'send_message', arguments: ARGS }, token.access_token!)
    await retry(ARGS, first.body!.result.requestState, { action: 'accept', content: { approval_choice: 'ALLOW_TOOL_ALWAYS' } }, token.access_token!)
    expect(fake.standingApprovals).toEqual([{ sub: fake.accounts[0]!.sub, tool: 'send_message', choice: 'ALLOW_TOOL_ALWAYS' }])
    const next = await rpc('tools/call', { name: 'send_message', arguments: ARGS }, token.access_token!)
    expect(next.body!.result.resultType).toBe('complete')
  })

  test('the admin_policy_block switch answers the documented AdminPolicyBlock error result', async () => {
    const { body: token } = await tokens()
    fake.switches.toolCall = 'admin_policy_block'
    const { body } = await rpc('tools/call', { name: 'send_message', arguments: ARGS }, token.access_token!)
    expect(body!.result.isError).toBe(true)
    expect(body!.result.content[0].text).toBe(
      'Action could not be completed. Your administrator has blocked third-party agents from performing this action.',
    )
    expect(body!.result._meta['google.com/error'].details[0].reason).toBe('AdminPolicyBlock')
  })
})

describe('the OAuth server', () => {
  test('publishes an OpenID discovery document and no RFC 8414 document or registration endpoint', async () => {
    const document = (await (await fetch(`${fake.baseUrl}/.well-known/openid-configuration`)).json()) as Record<string, unknown>
    expect(document.issuer).toBe(fake.baseUrl)
    expect(document.token_endpoint_auth_methods_supported).toEqual(['client_secret_post', 'client_secret_basic'])
    expect(document.registration_endpoint).toBeUndefined()
    expect((await fetch(`${fake.baseUrl}/.well-known/oauth-authorization-server`)).status).toBe(404)
  })

  test('the authorize endpoint redirects back with code, state and iss, and records the scope it was asked for', async () => {
    const { query } = await tokens()
    expect(query.get('state')).toBe('state-1')
    expect(query.get('iss')).toBe(fake.baseUrl)
    expect(query.get('code')).toBeTruthy()
    expect(fake.authorizations[0]).toMatchObject({
      scope: 'https://www.googleapis.com/auth/gmail.send openid email',
      accessType: 'offline',
      prompt: 'consent',
      email: 'owner@example.com',
    })
  })

  test('the code exchange gives a refresh token only for offline access, and an RS256 id_token that verifies', async () => {
    const offline = await tokens()
    expect(offline.body.refresh_token).toMatch(/^1\/\//)
    const online = await tokens({ offline: false })
    expect(online.body.refresh_token).toBeUndefined()
    const keys = createRemoteJWKSet(new URL(`${fake.baseUrl}/oauth2/v3/certs`))
    const { payload, protectedHeader } = await jwtVerify(offline.body.id_token!, keys, { issuer: fake.baseUrl, audience: fake.clientId })
    expect(protectedHeader.alg).toBe('RS256')
    expect(payload).toMatchObject({ sub: fake.accounts[0]!.sub, email: 'owner@example.com' })
    expect(typeof payload.exp).toBe('number')
  })

  test('the authorize endpoint accepts only a registered redirect URI, exactly', async () => {
    for (const redirectUri of [`${REDIRECT_URI}/`, 'http://localhost:7400/oauth/callback?x=1', 'http://127.0.0.1:7400/oauth/callback', 'https://attacker.example/cb']) {
      const url = new URL(`${fake.baseUrl}/o/oauth2/v2/auth`)
      url.search = new URLSearchParams({ client_id: fake.clientId, redirect_uri: redirectUri, response_type: 'code', code_challenge: 'x' }).toString()
      const response = await fetch(url, { redirect: 'manual' })
      expect(response.status).toBe(400)
      expect(((await response.json()) as { error?: string }).error).toBe('redirect_uri_mismatch')
    }
    expect(fake.authorizations).toEqual([])
  })

  test('the token endpoint checks the client secret, the PKCE verifier, the redirect URI, and uses a code once', async () => {
    const verifier = 'w'.repeat(64)
    const authorize = async () => {
      const url = new URL(`${fake.baseUrl}/o/oauth2/v2/auth`)
      url.search = new URLSearchParams({
        client_id: fake.clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        scope: 'openid',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      }).toString()
      return (await signIn(url.toString())).get('code')!
    }
    const exchange = async (code: string, overrides: Record<string, string>) => {
      const form = {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        client_id: fake.clientId,
        client_secret: fake.clientSecret,
        ...overrides,
      }
      const response = await fetch(`${fake.baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form),
      })
      return { status: response.status, error: ((await response.json()) as { error?: string }).error }
    }
    expect(await exchange(await authorize(), { client_secret: 'wrong' })).toEqual({ status: 401, error: 'invalid_client' })
    expect(await exchange(await authorize(), { code_verifier: 'x'.repeat(64) })).toEqual({ status: 400, error: 'invalid_grant' })
    expect(await exchange(await authorize(), { redirect_uri: 'http://localhost:7400/other' })).toEqual({ status: 400, error: 'redirect_uri_mismatch' })
    const code = await authorize()
    expect((await exchange(code, {})).status).toBe(200)
    expect(await exchange(code, {})).toEqual({ status: 400, error: 'invalid_grant' })
  })

  test('the refresh grant gives a new access token and no new refresh token; the invalid_grant switch refuses it', async () => {
    const { body } = await tokens()
    const refresh = async () => {
      const response = await fetch(`${fake.baseUrl}/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: `Basic ${Buffer.from(`${fake.clientId}:${fake.clientSecret}`).toString('base64')}`,
        },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: body.refresh_token! }),
      })
      return { status: response.status, body: (await response.json()) as Record<string, string> }
    }
    const ok = await refresh()
    expect(ok.status).toBe(200)
    expect(ok.body.access_token).not.toBe(body.access_token)
    expect(ok.body.refresh_token).toBeUndefined()
    fake.switches.refresh = 'invalid_grant'
    expect(await refresh()).toEqual({
      status: 400,
      body: { error: 'invalid_grant', error_description: expect.stringMatching(/^Token has been expired or revoked\. \[desc-/) },
    })
  })
})
