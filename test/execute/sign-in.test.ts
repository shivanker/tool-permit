// Connecting Google: startConnect and finishConnect against the fake Google
// and a real Postgres. See docs/design.md, "Connecting Google".

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { ConnectError } from '../../src/core/types.ts'
import { readTokens } from '../../src/execute/vault.ts'
import { signIn } from '../fake-google/server.ts'
import { bearerOf, connectionRow, expectCleanLog, type Harness, policyVersion, secretRow, startHarness } from './harness.ts'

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
})

const connectError = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof ConnectError) return error.code
    throw error
  }
  throw new Error('expected a ConnectError')
}

describe('the authorization URL', () => {
  test('asks for exactly the catalogue\'s scopes, offline access and consent, with PKCE and our redirect URI', async () => {
    const connectionId = await h.createConnection()
    const { authorizationUrl } = await h.executor.startConnect('alice', connectionId, 'session-1')
    const url = new URL(authorizationUrl)
    expect(url.origin + url.pathname).toBe(`${h.fake.baseUrl}/o/oauth2/v2/auth`)
    const params = url.searchParams
    expect(params.get('scope')).toBe('https://www.googleapis.com/auth/gmail.send openid email')
    expect(params.getAll('scope')).toHaveLength(1)
    expect(params.get('access_type')).toBe('offline')
    expect(params.get('prompt')).toBe('consent')
    expect(params.getAll('prompt')).toHaveLength(1)
    expect(params.get('client_id')).toBe(h.fake.clientId)
    expect(params.get('response_type')).toBe('code')
    expect(params.get('code_challenge_method')).toBe('S256')
    expect(params.get('redirect_uri')).toBe(`${h.config.shared.appOrigin}/oauth/callback`)
    expect(params.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(params.has('resource')).toBe(false)
    // The verifier is not in the URL, and the flow row holds only hashes and a sealed value.
    const flow = await h.db.pool.query('SELECT state_hash, session_hash, sealed FROM oauth_flows WHERE connection_id = $1', [connectionId])
    expect(flow.rowCount).toBe(1)
    expect(flow.rows[0].sealed.toString('utf8')).not.toContain('verifier')
  })

  test('is refused for a connection of another profile, as if it did not exist', async () => {
    const connectionId = await h.createConnection('bob')
    expect(await connectError(h.executor.startConnect('alice', connectionId, 'session-1'))).toBe('no_such_connection')
    expect(await connectError(h.executor.startConnect('alice', 'not-a-uuid', 'session-1'))).toBe('no_such_connection')
  })
})

describe('a sign-in', () => {
  test('works with the pre-registered client: no registration, and the token request names our client', async () => {
    const connectionId = await h.createConnection()
    const before = await policyVersion(h)
    await h.connect(connectionId)
    const row = await connectionRow(h, connectionId)
    expect(row).toMatchObject({ status: 'connected', account: 'owner@example.com', account_sub: h.fake.accounts[0]!.sub, generation: 1 })
    expect(await policyVersion(h)).toBeGreaterThan(before)
    expect(h.fake.requests.some((request) => request.path.includes('register'))).toBe(false)
    const tokenRequest = h.fake.requests.find((request) => request.path === '/token')!
    expect(tokenRequest.headers.authorization).toBe(
      `Basic ${Buffer.from(`${encodeURIComponent(h.fake.clientId)}:${encodeURIComponent(h.fake.clientSecret)}`).toString('base64')}`,
    )
    expect(h.fake.authorizations[0]!.scope).toBe('https://www.googleapis.com/auth/gmail.send openid email')
    // finishConnect fetched the tool list.
    expect(row.tools.map((tool) => tool.name)).toEqual(['send_message', 'reply', 'forward'])
  })

  test('stores the tokens sealed: the table does not show them, and they open only with the vault key', async () => {
    const connectionId = await h.createConnection()
    await h.connect(connectionId)
    const row = await secretRow(h, connectionId)
    expect(row?.generation).toBe(1)
    const stored = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    const { access_token: access, refresh_token: refresh } = stored!.value.tokens
    expect(access).toMatch(/^ya29\./)
    expect(refresh).toMatch(/^1\/\//)
    for (const secret of [access, refresh!]) {
      expect(row!.sealed.includes(Buffer.from(secret))).toBe(false)
      expect(row!.sealed.toString('hex')).not.toContain(Buffer.from(secret).toString('hex'))
    }
    // No id_token is kept.
    expect(stored!.value.tokens.id_token).toBeUndefined()
    const otherKey = Buffer.alloc(32, 7)
    expect(await readTokens(h.db.pool, otherKey, 'alice', connectionId)).toBeNull()
  })

  test.each([
    ['an unknown state', async (query: URLSearchParams) => query.set('state', 'made-up')],
    ['an expired state', async () => {
      await h.db.pool.query("UPDATE oauth_flows SET expires_at = clock_timestamp() - interval '1 second'")
    }],
  ])('a finish with %s fails and connects nothing', async (_name, spoil) => {
    const connectionId = await h.createConnection()
    const { authorizationUrl } = await h.executor.startConnect('alice', connectionId, 'session-1')
    const query = await signIn(authorizationUrl)
    await spoil(query)
    expect(await connectError(h.executor.finishConnect('alice', 'session-1', query))).toBe('no_such_flow')
    expect(await connectionRow(h, connectionId)).toMatchObject({ status: 'new', account_sub: null, generation: 0 })
    expect(await secretRow(h, connectionId)).toBeNull()
  })

  test('a finish with a state that was used already fails', async () => {
    const connectionId = await h.createConnection()
    const { authorizationUrl } = await h.executor.startConnect('alice', connectionId, 'session-1')
    const query = await signIn(authorizationUrl)
    await h.executor.finishConnect('alice', 'session-1', query)
    expect(await connectError(h.executor.finishConnect('alice', 'session-1', query))).toBe('no_such_flow')
    expect((await connectionRow(h, connectionId)).generation).toBe(1)
  })

  test('a finish from another session or another profile fails, and leaves the flow to its own session', async () => {
    const connectionId = await h.createConnection()
    const { authorizationUrl } = await h.executor.startConnect('alice', connectionId, 'session-1')
    const query = await signIn(authorizationUrl)
    expect(await connectError(h.executor.finishConnect('alice', 'session-2', query))).toBe('no_such_flow')
    expect(await connectError(h.executor.finishConnect('bob', 'session-1', query))).toBe('no_such_flow')
    expect((await connectionRow(h, connectionId)).status).toBe('new')
    await h.executor.finishConnect('alice', 'session-1', query)
    expect((await connectionRow(h, connectionId)).status).toBe('connected')
  })

  test('an error from Google in the callback connects nothing and uses up the flow', async () => {
    const connectionId = await h.createConnection()
    const { authorizationUrl } = await h.executor.startConnect('alice', connectionId, 'session-1')
    const query = await signIn(authorizationUrl)
    const refused = new URLSearchParams({ state: query.get('state')!, error: 'access_denied', error_description: '<b>hi</b>' })
    expect(await connectError(h.executor.finishConnect('alice', 'session-1', refused))).toBe('provider_refused')
    expect(await connectError(h.executor.finishConnect('alice', 'session-1', query))).toBe('no_such_flow')
    expect((await connectionRow(h, connectionId)).status).toBe('new')
  })

  test('a callback whose iss is not the authorization server fails (the SDK\'s mix-up check)', async () => {
    const connectionId = await h.createConnection()
    const { authorizationUrl } = await h.executor.startConnect('alice', connectionId, 'session-1')
    const query = await signIn(authorizationUrl)
    query.set('iss', 'https://attacker.example')
    expect(await connectError(h.executor.finishConnect('alice', 'session-1', query))).toBe('failed')
    expect(h.fake.requests.some((request) => request.path === '/token')).toBe(false)
    expect((await connectionRow(h, connectionId)).status).toBe('new')
  })

  test('a token response without an id_token connects nothing', async () => {
    const connectionId = await h.createConnection()
    h.fake.switches.codeExchange = 'no_id_token'
    expect(await connectError(h.connect(connectionId))).toBe('provider_refused')
    expect(await connectionRow(h, connectionId)).toMatchObject({ status: 'new', account_sub: null, generation: 0 })
    expect(await secretRow(h, connectionId)).toBeNull()
  })

  test('a token response without a refresh token connects nothing', async () => {
    const connectionId = await h.createConnection()
    h.fake.switches.codeExchange = 'no_refresh_token'
    expect(await connectError(h.connect(connectionId))).toBe('provider_refused')
    expect((await connectionRow(h, connectionId)).status).toBe('new')
    expect(await secretRow(h, connectionId)).toBeNull()
  })

  test('a sign-in in which the permission to send was not granted connects nothing', async () => {
    const connectionId = await h.createConnection()
    h.fake.switches.grant = 'without_send'
    expect(await connectError(h.connect(connectionId))).toBe('provider_refused')
    expect((await connectionRow(h, connectionId)).status).toBe('new')
    expect(await secretRow(h, connectionId)).toBeNull()
    // The same connection signs in when the permission is granted.
    h.fake.switches.grant = 'requested'
    await h.connect(connectionId)
    expect((await connectionRow(h, connectionId)).status).toBe('connected')
  })

  test.each(['expired', 'wrong_audience', 'wrong_key'] as const)('an id_token that is %s connects nothing', async (kind) => {
    const connectionId = await h.createConnection()
    h.fake.switches.idToken = kind
    expect(await connectError(h.connect(connectionId))).toBe('failed')
    expect((await connectionRow(h, connectionId)).status).toBe('new')
    expect(await secretRow(h, connectionId)).toBeNull()
  })

  test('a sign-in with another Google account changes nothing, and the next call still uses the first account\'s token (guarantee 25)', async () => {
    const connectionId = await h.createConnection()
    await h.connect(connectionId)
    const rowBefore = await connectionRow(h, connectionId)
    const secretBefore = await secretRow(h, connectionId)
    const versionBefore = await policyVersion(h)

    h.fake.switches.signInAs = 'other@example.com'
    expect(await connectError(h.connect(connectionId))).toBe('other_account')
    expect(await connectionRow(h, connectionId)).toEqual(rowBefore)
    expect(await secretRow(h, connectionId)).toEqual(secretBefore)
    expect(await policyVersion(h)).toBe(versionBefore)

    h.fake.switches.confirmationRounds = 0
    const { beforeSend } = h.counter()
    const outcome = await h.callTool({
      profile: 'alice',
      connectionId,
      generation: rowBefore.generation,
      tool: 'send_message',
      arguments: h.mailArgs(),
      beforeSend,
    })
    expect(outcome.kind).toBe('succeeded')
    const [call] = h.fake.toolCalls()
    expect(h.fake.accountOfToken(bearerOf(call!)!)?.email).toBe('owner@example.com')
    expect(h.fake.sentMail.map((mail) => mail.email)).toEqual(['owner@example.com'])
  })

  test('a second sign-in with the same account starts a new generation and replaces the tokens', async () => {
    const connectionId = await h.createConnection()
    await h.connect(connectionId)
    const first = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    await h.connect(connectionId)
    const second = await readTokens(h.db.pool, h.config.execute.vaultKey, 'alice', connectionId)
    expect(second!.generation).toBe(2)
    expect(second!.value.tokens.access_token).not.toBe(first!.value.tokens.access_token)
    expect((await connectionRow(h, connectionId)).generation).toBe(2)
  })

  test('without a configured Google client nothing starts', async () => {
    const bare = await startHarness({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' })
    try {
      const connectionId = await bare.createConnection()
      expect(await connectError(bare.executor.startConnect('alice', connectionId, 'session-1'))).toBe('not_configured')
    } finally {
      await bare.stop()
    }
  })
})
