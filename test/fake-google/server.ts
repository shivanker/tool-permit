// A fake of Google's servers for tests: the OAuth server (accounts.google.com,
// oauth2.googleapis.com, the key list) and a Gmail MCP server
// (gmailmcp.googleapis.com/mcp/v1), all on one 127.0.0.1 origin.
//
// It follows Google's documentation as closely as the documentation allows:
// - https://developers.google.com/workspace/guides/mcp-elicitation (the
//   confirmation flow, with its exact JSON, the errors and the -32021 refusal)
// - https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/send_message
// - https://developers.google.com/identity/openid-connect/openid-connect (the
//   discovery document, the token endpoint, the id_token)
//
// The MCP side is written by hand with node:http, not with
// @modelcontextprotocol/server. The SDK's server would answer in its own way
// (its own status codes, its own validation, its own errors), and the point of
// this fake is to answer the way Google does, including the broken answers
// that the switches below produce.
//
// Everything it receives is recorded, so a test can say "nothing reached the
// tool server", count the tools/call requests, and see which token each one
// carried.

import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import canonicalize from 'canonicalize'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { SENDING_TOOLS, toolList } from './tools.ts'

export const PROTOCOL_VERSION = '2026-07-28'
const GOOGLE_ERROR_KEY = 'google.com/error'
const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo'

export interface FakeAccount {
  /** Google's permanent id of the account. */
  sub: string
  email: string
}

export interface FakeGoogleOptions {
  clientId?: string
  clientSecret?: string
  accounts?: FakeAccount[]
  /** 0 (the default) picks a free port. */
  port?: number
  /** Default 127.0.0.1. */
  host?: string
  /** The base URL that clients use, if not http://<host>:<port> (in Docker, the service name). */
  publicUrl?: string
  /**
   * The OAuth client's registered redirect URIs. Google accepts exactly
   * these at the authorize endpoint and shows an error page for any other.
   * Also settable later, on `fake.redirectUris`.
   */
  redirectUris?: string[]
}

/** A request as the fake received it. `body` is parsed JSON, a parsed form, or the raw text. */
export interface RecordedRequest {
  method: string
  path: string
  query: Record<string, string>
  /** Header names in lower case. */
  headers: Record<string, string>
  body: unknown
}

export interface SentMail {
  tool: string
  sub: string
  email: string
  arguments: Record<string, unknown>
}

/** What a sign-in asked for at the authorize endpoint. */
export interface AuthorizationRecord {
  clientId: string
  redirectUri: string
  scope: string
  accessType: string | null
  prompt: string | null
  state: string | null
  codeChallengeMethod: string | null
  resource: string | null
  email: string
}

/**
 * Switches that a test sets on `fake.switches`. `reset()` puts them back.
 * Each changes one thing from Google's normal behaviour.
 */
export interface FakeGoogleSwitches {
  /** How many confirmation forms a sending call answers before it sends. 0: it sends at once. */
  confirmationRounds: number
  /** The shape of the form. Only `google` is what Google sends. */
  form: 'google' | 'two_inputs' | 'other_key' | 'no_allow_once' | 'two_required'
  /** The form's requestState. Only `normal` (an opaque string) is what Google sends. */
  requestState: 'normal' | 'number' | 'none'
  /** Changes send_message's description, as if Google had changed the tool. */
  toolRevision: number
  /**
   * How tools/list answers. `oversized`: more than 1 MiB of JSON, chunked.
   * The others answer an event stream whose first event is the whole list
   * under the sent id, followed by: `answer_then_cut`, nothing, and the
   * connection is closed (the stream does not end); `answer_then_oversized`,
   * notifications past 1 MiB; `two_answers`, a second answer under the same
   * id with another list.
   */
  toolsList: 'normal' | 'oversized' | 'answer_then_cut' | 'answer_then_oversized' | 'two_answers'
  /**
   * Splits the tool list into pages: the first page is the usual list, then
   * `pages - 1` more pages of one filler tool each, whose description has
   * `padBytes` bytes. Each page is answered after `delayMs`. null: one page.
   */
  toolsListPaging: { pages: number; delayMs: number; padBytes: number } | null
  /** What the MCP endpoint does with a tools/call that carries a good token. */
  toolCall:
    | 'normal'
    | 'status_403'
    | 'status_500'
    | 'rpc_invalid_params'
    | 'error_result'
    | 'user_denied'
    | 'admin_policy_block'
    | 'hang'
    | 'drop_after_send'
    | 'not_json'
    | 'redirect'
    /**
     * HTTP 421 Misdirected Request to the first tools/call, then normal. The
     * Fetch standard has a client send a request again on a new connection
     * after a 421; tool-permit must not.
     */
    | 'status_421'
    /** The mail goes out; the answer carries another id (a number, the sent id plus 1000). */
    | 'wrong_id'
    /** The mail goes out; the answer is -32602 under the sent id as a string ("1" for 1). */
    | 'string_id'
    /**
     * The mail goes out; the answer is a JSON -32602 whose envelope has two
     * `id` keys, another id first and the sent id last (JSON.parse keeps the last).
     */
    | 'duplicate_id'
    /** The mail goes out; the answer is a JSON -32602 whose id is the sent id plus 1e-16, which rounds to the sent id. */
    | 'fractional_id'
    /** The mail goes out; the answer is a JSON -32602 whose id is the sent id written with an exponent (`1e0` for 1). */
    | 'exponent_id'
    /**
     * The mail goes out; the answer is a stream whose first event is an
     * unrelated -32602 error (id plus 1000), then an answer with the sent id
     * whose result the SDK cannot read.
     */
    | 'stray_error_line'
    /** The mail goes out; the answer is a JSON body of more than 1 MiB, sent chunked (no length). */
    | 'oversized'
    /** The mail goes out; the answer is an event stream whose notifications pass 1 MiB before the answer. */
    | 'oversized_stream'
    /** The mail goes out; the answer is one event stream with the events in `stream`, in order. */
    | 'stream'
  /**
   * The events of the `stream` answer: `refusal` (-32602 under the sent id),
   * `success` (a result under the sent id), `malformed` (an event whose data
   * is not JSON), `pause` (100 ms, so that the client has handled what came
   * before), `cut` (the connection is closed: the stream does not end),
   * `open` (nothing more is sent, and the stream is left open),
   * `unfinished` (a success under the sent id without the blank line that
   * ends an event: a parser drops it when the body ends). Without `cut` or
   * `open` the stream ends as it should.
   */
  stream: ('refusal' | 'success' | 'malformed' | 'pause' | 'cut' | 'open' | 'unfinished')[]
  /** Answer 401 to every tools/call, whatever the token. */
  rejectAllTokens: boolean
  /** Answer the MCP endpoint as Server-Sent Events instead of JSON. Google does both. */
  sse: boolean
  /**
   * What the token endpoint does with a refresh. `status_421`: HTTP 421 to the
   * first refresh, then normal. `malformed_error`: an error page that is not
   * an OAuth error. `not_json`: a 200 that is not JSON. `oversized`: a
   * token answer of more than 64 KiB. `trickle`: the headers, then a byte
   * every 100 ms, never ending.
   */
  refresh: 'normal' | 'invalid_grant' | 'status_421' | 'malformed_error' | 'not_json' | 'oversized' | 'trickle'
  /**
   * Each refresh answers a new refresh token and revokes the one it used, as
   * Google may do. A second refresh with the old token gets invalid_grant.
   */
  rotateRefreshTokens: boolean
  /** What the token endpoint does with an authorization code. */
  codeExchange: 'normal' | 'no_refresh_token' | 'no_id_token' | 'redirect'
  /** How the id_token is made. */
  idToken: 'normal' | 'expired' | 'wrong_audience' | 'wrong_key'
  /** Where the `redirect` switches send the client, and the base URL of the `discovery` switch's other endpoints. */
  redirectTo: string
  /** What the discovery document names. Only `normal` is Google's: the others name an endpoint at `redirectTo`. */
  discovery: 'normal' | 'other_token_endpoint' | 'other_jwks_uri' | 'other_authorization_endpoint'
  /** The address of the account that signs in at the next authorize. */
  signInAs: string
  /**
   * What the owner grants at the next authorize. `without_send`: everything
   * asked for but gmail.send, as when the owner unticks it on Google's
   * consent screen.
   */
  grant: 'requested' | 'without_send'
}

export interface FakeGoogle {
  baseUrl: string
  /** The MCP endpoint, `<baseUrl>/mcp/v1`. */
  mcpUrl: string
  clientId: string
  clientSecret: string
  /** The registered redirect URIs (see FakeGoogleOptions). */
  redirectUris: string[]
  accounts: FakeAccount[]
  switches: FakeGoogleSwitches
  /** Every HTTP request, in order. */
  requests: RecordedRequest[]
  /** Every mail the fake "sent". */
  sentMail: SentMail[]
  authorizations: AuthorizationRecord[]
  /** Choices other than ALLOW_ONCE and DENY_ONCE that a client sent. Each would allow future calls. */
  standingApprovals: { sub: string; tool: string; choice: string }[]
  /** Every secret the fake handed out: codes, access tokens, refresh tokens, id_tokens. For log checks. */
  issuedSecrets(): string[]
  /** The tools/call requests that reached the MCP endpoint. */
  toolCalls(): RecordedRequest[]
  /** The account an access token was issued to, or null. */
  accountOfToken(accessToken: string): FakeAccount | null
  /** Treats every access token issued so far as expired: the next call with one gets 401. */
  expireAccessTokens(): void
  /**
   * Holds refresh answers until the returned function is called. With a
   * count, it lets that many of the held answers go, in the order their
   * requests arrived, and keeps holding the rest; without, it lets all go and
   * stops holding.
   */
  holdRefresh(): (count?: number) => void
  /**
   * Holds the answer to the next tools/list. The list is taken when the
   * request arrives (with the switches as they are then); the answer goes out
   * on release().
   */
  holdNextToolsList(): { arrived: Promise<void>; release(): void }
  /** Puts the switches back and forgets the records. Tokens stay valid. */
  reset(): void
  stop(): Promise<void>
}

function defaultSwitches(accounts: FakeAccount[]): FakeGoogleSwitches {
  return {
    confirmationRounds: 1,
    form: 'google',
    requestState: 'normal',
    toolRevision: 0,
    toolsList: 'normal',
    toolsListPaging: null,
    toolCall: 'normal',
    stream: [],
    rejectAllTokens: false,
    sse: false,
    refresh: 'normal',
    rotateRefreshTokens: false,
    codeExchange: 'normal',
    idToken: 'normal',
    redirectTo: 'http://127.0.0.1:9',
    discovery: 'normal',
    signInAs: accounts[0]!.email,
    grant: 'requested',
  }
}

interface Code {
  clientId: string
  redirectUri: string
  challenge: string
  challengeMethod: string
  scope: string
  offline: boolean
  account: FakeAccount
  used: boolean
}

interface AccessToken {
  account: FakeAccount
  /** The scopes granted, space-separated. */
  scope: string
  clientId: string
  expired: boolean
}

interface Challenge {
  binding: string
  sub: string
  tool: string
  round: number
  used: boolean
}

/** The confirmation choices Google offers for a send, in its order. */
const CHOICES = ['ALLOW_ONCE', 'ALLOW_AUDIENCE_ALWAYS', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE']
const CHOICE_NAMES = ['Allow once', 'Always allow for these recipients', 'Always allow this tool', "Don't allow"]
const DENIED_TEXT = 'Action canceled. The user declined the confirmation request.'
const BLOCKED_TEXT = 'Action could not be completed. Your administrator has blocked third-party agents from performing this action.'

const random = (bytes: number) => randomBytes(bytes).toString('base64url')
/** The scope a token needs for Gmail's sending tools. */
const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send'

export async function startFakeGoogle(options: FakeGoogleOptions = {}): Promise<FakeGoogle> {
  const clientId = options.clientId ?? 'fake-client-id.apps.googleusercontent.com'
  const clientSecret = options.clientSecret ?? `GOCSPX-${random(18)}`
  const accounts = options.accounts ?? [
    { sub: '110000000000000000001', email: 'owner@example.com' },
    { sub: '110000000000000000002', email: 'other@example.com' },
  ]

  // Signing keys for the id_token. `otherKey` signs the id_tokens of the
  // `wrong_key` switch: its public half is not in the key list.
  const keys = await generateKeyPair('RS256', { extractable: true })
  const otherKey = await generateKeyPair('RS256', { extractable: true })
  const kid = random(8)
  const jwk = { ...(await exportJWK(keys.publicKey)), kid, alg: 'RS256', use: 'sig' }
  // Binds requestState to the arguments, as Google's requestBinding does.
  const bindingKey = randomBytes(32)

  const codes = new Map<string, Code>()
  const accessTokens = new Map<string, AccessToken>()
  const refreshTokens = new Map<string, { account: FakeAccount; clientId: string; scope: string }>()
  const challenges = new Map<string, Challenge>()
  const issued: string[] = []
  // A hold on the next tools/list: called when the request arrives, returns the wait.
  let toolsListHold: (() => Promise<void>) | null = null
  // While refreshes are held: the waiting answers, in arrival order.
  let refreshHeld = false
  const heldRefreshes: (() => void)[] = []

  const fake: FakeGoogle = {
    baseUrl: '',
    mcpUrl: '',
    clientId,
    clientSecret,
    redirectUris: [...(options.redirectUris ?? [])],
    accounts,
    switches: defaultSwitches(accounts),
    requests: [],
    sentMail: [],
    authorizations: [],
    standingApprovals: [],
    issuedSecrets: () => [...issued],
    toolCalls: () =>
      fake.requests.filter(
        (request) => request.path === '/mcp/v1' && (request.body as { method?: unknown } | null)?.method === 'tools/call',
      ),
    accountOfToken: (token) => accessTokens.get(token)?.account ?? null,
    expireAccessTokens: () => {
      for (const token of accessTokens.values()) token.expired = true
    },
    holdRefresh: () => {
      refreshHeld = true
      return (count?: number) => {
        if (count === undefined) refreshHeld = false
        for (const release of heldRefreshes.splice(0, count ?? heldRefreshes.length)) release()
      }
    },
    holdNextToolsList: () => {
      let arrive!: () => void
      let release!: () => void
      const arrived = new Promise<void>((resolve) => {
        arrive = resolve
      })
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      toolsListHold = () => {
        arrive()
        return released
      }
      return { arrived, release }
    },
    reset: () => {
      fake.switches = defaultSwitches(accounts)
      fake.requests.length = 0
      fake.sentMail.length = 0
      fake.authorizations.length = 0
      fake.standingApprovals.length = 0
    },
    stop: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }

  const issue = (prefix: string): string => {
    const value = `${prefix}${random(32)}`
    issued.push(value)
    return value
  }

  // ---------------------------------------------------------------- helpers

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers })
    res.end(text)
  }

  // An MCP answer: JSON, or one SSE event when the `sse` switch is on.
  const sendRpc = (res: ServerResponse, status: number, message: unknown) => {
    if (fake.switches.sse && status === 200) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`)
      return
    }
    send(res, status, message)
  }

  // An answer that never ends: the headers, then a byte every 100 ms until the client goes away.
  const trickle = (res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{')
    const timer = setInterval(() => res.write(' '), 100)
    res.on('close', () => clearInterval(timer))
  }

  const rpcError = (id: unknown, code: number, message: string, data?: unknown) => ({
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  })

  const serverInfo = { name: 'Gmail MCP (fake)', version: '1.0.0' }
  const rpcResult = (id: unknown, result: Record<string, unknown>) => ({
    jsonrpc: '2.0',
    id,
    result: { ...result, _meta: { ...(result._meta as object | undefined), [SERVER_INFO_KEY]: serverInfo } },
  })

  const googleError = (reason: string, text: string, status: string, code: number) => ({
    resultType: 'complete',
    isError: true,
    content: [{ type: 'text', text }],
    _meta: {
      [GOOGLE_ERROR_KEY]: {
        code,
        message: text,
        status,
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'mcp.googleapis.com' }],
      },
    },
  })

  const bindingOf = (sub: string, tool: string, args: unknown, elicitationId: string) =>
    createHmac('sha256', bindingKey)
      .update(`${sub}\n${tool}\n${canonicalize(args) ?? 'null'}\n${elicitationId}`)
      .digest('base64url')

  // ---------------------------------------------------------------- OAuth

  const discovery = () => ({
    issuer: fake.baseUrl,
    authorization_endpoint:
      fake.switches.discovery === 'other_authorization_endpoint' ? `${fake.switches.redirectTo}/auth` : `${fake.baseUrl}/o/oauth2/v2/auth`,
    token_endpoint: fake.switches.discovery === 'other_token_endpoint' ? `${fake.switches.redirectTo}/token` : `${fake.baseUrl}/token`,
    userinfo_endpoint: `${fake.baseUrl}/v1/userinfo`,
    revocation_endpoint: `${fake.baseUrl}/revoke`,
    jwks_uri: fake.switches.discovery === 'other_jwks_uri' ? `${fake.switches.redirectTo}/certs` : `${fake.baseUrl}/oauth2/v3/certs`,
    response_types_supported: ['code', 'token', 'id_token', 'code token', 'code id_token', 'token id_token', 'code token id_token', 'none'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    scopes_supported: ['openid', 'email', 'profile'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    claims_supported: ['aud', 'email', 'email_verified', 'exp', 'iat', 'iss', 'name', 'sub'],
    code_challenge_methods_supported: ['plain', 'S256'],
    grant_types_supported: [
      'authorization_code',
      'refresh_token',
      'urn:ietf:params:oauth:grant-type:device_code',
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
    ],
    // Google sends `iss` back with the code (RFC 9207).
    authorization_response_iss_parameter_supported: true,
  })

  const authorize = (req: RecordedRequest, res: ServerResponse) => {
    const q = req.query
    // Google shows an error page, not a redirect, for an unknown client or a missing redirect_uri.
    if (q.client_id !== clientId) return send(res, 400, { error: 'invalid_client', error_description: 'The OAuth client was not found.' })
    if (!q.redirect_uri) return send(res, 400, { error: 'invalid_request', error_description: 'Missing required parameter: redirect_uri' })
    // Exactly a registered URI, compared as a string, as Google does.
    if (!fake.redirectUris.includes(q.redirect_uri)) {
      return send(res, 400, { error: 'redirect_uri_mismatch', error_description: 'The redirect URI in the request does not match the ones authorized.' })
    }
    const account = accounts.find((item) => item.email === fake.switches.signInAs)
    if (!account) throw new Error('signInAs names no account')
    fake.authorizations.push({
      clientId: q.client_id,
      redirectUri: q.redirect_uri,
      scope: q.scope ?? '',
      accessType: q.access_type ?? null,
      prompt: q.prompt ?? null,
      state: q.state ?? null,
      codeChallengeMethod: q.code_challenge_method ?? null,
      resource: q.resource ?? null,
      email: account.email,
    })
    const back = new URL(q.redirect_uri)
    if (q.response_type !== 'code' || !q.code_challenge) {
      back.searchParams.set('error', 'invalid_request')
    } else {
      const code = issue('4/0A')
      const requested = (q.scope ?? '').split(' ').filter((item) => item !== '')
      const granted = fake.switches.grant === 'without_send' ? requested.filter((item) => item !== GMAIL_SEND_SCOPE) : requested
      codes.set(code, {
        clientId,
        redirectUri: q.redirect_uri,
        challenge: q.code_challenge,
        challengeMethod: q.code_challenge_method ?? 'plain',
        scope: granted.join(' '),
        offline: q.access_type === 'offline',
        account,
        used: false,
      })
      if (q.state !== undefined) back.searchParams.set('state', q.state)
      back.searchParams.set('iss', fake.baseUrl)
      back.searchParams.set('code', code)
      back.searchParams.set('scope', granted.join(' '))
      back.searchParams.set('authuser', '0')
      back.searchParams.set('prompt', 'consent')
    }
    res.writeHead(302, { location: back.toString() })
    res.end()
  }

  /** The client of a token request: HTTP Basic or the form, as Google allows both. */
  const tokenClient = (req: RecordedRequest, form: Record<string, string>): string | null => {
    const header = req.headers.authorization
    let id = form.client_id
    let secret = form.client_secret
    if (header?.startsWith('Basic ')) {
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
      const colon = decoded.indexOf(':')
      id = decodeURIComponent(decoded.slice(0, colon))
      secret = decodeURIComponent(decoded.slice(colon + 1))
    }
    return id === clientId && secret === clientSecret ? id : null
  }

  const idTokenFor = async (account: FakeAccount): Promise<string> => {
    const now = Math.floor(Date.now() / 1000)
    const expired = fake.switches.idToken === 'expired'
    const token = await new SignJWT({ azp: clientId, email: account.email, email_verified: true })
      .setProtectedHeader({ alg: 'RS256', kid, typ: 'JWT' })
      .setIssuer(fake.baseUrl)
      .setAudience(fake.switches.idToken === 'wrong_audience' ? 'another-client.apps.googleusercontent.com' : clientId)
      .setSubject(account.sub)
      .setIssuedAt(expired ? now - 7200 : now)
      .setExpirationTime(expired ? now - 3600 : now + 3600)
      .sign(fake.switches.idToken === 'wrong_key' ? otherKey.privateKey : keys.privateKey)
    issued.push(token)
    return token
  }

  // Error descriptions carry a value that is registered as a secret: the
  // provider's text must never reach a log or the console (the SDK writes it
  // to console.warn if it sees it).
  const described = (text: string) => `${text} [${issue('desc-')}]`

  const token = async (req: RecordedRequest, res: ServerResponse) => {
    const form = (req.body ?? {}) as Record<string, string>
    if (tokenClient(req, form) === null) return send(res, 401, { error: 'invalid_client', error_description: described('Unauthorized') })
    const grant = (error: string, description: string) => send(res, 400, { error, error_description: described(description) })

    if (form.grant_type === 'authorization_code') {
      if (fake.switches.codeExchange === 'redirect') {
        res.writeHead(307, { location: `${fake.switches.redirectTo}/token` })
        return res.end()
      }
      const code = codes.get(form.code ?? '')
      if (!code || code.used) return grant('invalid_grant', 'Malformed auth code.')
      code.used = true
      if (code.redirectUri !== form.redirect_uri) return grant('redirect_uri_mismatch', 'Bad Request')
      const verifier = form.code_verifier ?? ''
      const expected =
        code.challengeMethod === 'S256' ? createHash('sha256').update(verifier).digest('base64url') : verifier
      if (expected !== code.challenge) return grant('invalid_grant', 'Invalid code verifier.')
      const access = issue('ya29.a0')
      accessTokens.set(access, { account: code.account, scope: code.scope, clientId, expired: false })
      const body: Record<string, unknown> = {
        access_token: access,
        expires_in: 3599,
        scope: code.scope,
        token_type: 'Bearer',
      }
      if (code.offline && fake.switches.codeExchange !== 'no_refresh_token') {
        const refresh = issue('1//0g')
        refreshTokens.set(refresh, { account: code.account, clientId, scope: code.scope })
        body.refresh_token = refresh
      }
      if (fake.switches.codeExchange !== 'no_id_token' && code.scope.split(' ').includes('openid')) {
        body.id_token = await idTokenFor(code.account)
      }
      return send(res, 200, body)
    }

    if (form.grant_type === 'refresh_token') {
      if (refreshHeld) await new Promise<void>((resolve) => heldRefreshes.push(resolve))
      if (fake.switches.refresh === 'status_421') {
        fake.switches.refresh = 'normal'
        return send(res, 421, { error: 'misdirected_request' })
      }
      if (fake.switches.refresh === 'malformed_error') return send(res, 400, `<html><body>Error ${issue('page-')}</body></html>`)
      if (fake.switches.refresh === 'not_json') return send(res, 200, `access_token=${issue('ya29.a0')}&oops`)
      if (fake.switches.refresh === 'oversized') {
        return send(res, 200, { access_token: issue('ya29.a0'), expires_in: 3599, token_type: 'Bearer', padding: 'x'.repeat(70 * 1024) })
      }
      if (fake.switches.refresh === 'trickle') return trickle(res)
      const refresh = refreshTokens.get(form.refresh_token ?? '')
      if (fake.switches.refresh === 'invalid_grant' || !refresh) {
        return grant('invalid_grant', 'Token has been expired or revoked.')
      }
      const access = issue('ya29.a0')
      accessTokens.set(access, { account: refresh.account, scope: refresh.scope, clientId, expired: false })
      if (fake.switches.rotateRefreshTokens) {
        const next = issue('1//0g')
        refreshTokens.delete(form.refresh_token ?? '')
        refreshTokens.set(next, refresh)
        return send(res, 200, { access_token: access, refresh_token: next, expires_in: 3599, scope: refresh.scope, token_type: 'Bearer' })
      }
      // Google answers a refresh without a new refresh token.
      return send(res, 200, { access_token: access, expires_in: 3599, scope: refresh.scope, token_type: 'Bearer' })
    }

    return grant('unsupported_grant_type', 'Invalid grant_type.')
  }

  // ---------------------------------------------------------------- MCP

  const confirmationForm = (args: Record<string, unknown>, clientName: string, tool: string) => {
    const to = Array.isArray(args.to) ? args.to.join(', ') : ''
    const message =
      `**To:** ${to}  \n**Subject:** ${typeof args.subject === 'string' ? args.subject : ''}  \n\n` +
      `${typeof args.body === 'string' ? args.body.slice(0, 200) : ''}`
    const property = (enumValues: string[], names: string[]) => ({
      type: 'string',
      title: `Allow ${clientName} to use ${tool} for these recipients?`,
      enum: enumValues,
      enumNames: names,
    })
    const request = (key: string, enumValues = CHOICES, names = CHOICE_NAMES) => ({
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message,
        requestedSchema: { type: 'object', required: [key], properties: { [key]: property(enumValues, names) } },
      },
    })
    switch (fake.switches.form) {
      case 'google':
        return { approval_choice: request('approval_choice') }
      case 'two_inputs':
        return {
          approval_choice: request('approval_choice'),
          reason: {
            method: 'elicitation/create',
            params: {
              mode: 'form',
              message: 'Why?',
              requestedSchema: { type: 'object', properties: { reason: { type: 'string' } } },
            },
          },
        }
      case 'other_key':
        return { choice: request('choice') }
      case 'no_allow_once':
        return { approval_choice: request('approval_choice', ['ALLOW_TOOL_ALWAYS', 'DENY_ONCE'], ['Always allow this tool', "Don't allow"]) }
      case 'two_required': {
        const form = request('approval_choice')
        form.params.requestedSchema.required.push('reason')
        return { approval_choice: form }
      }
    }
  }

  const challenge = (id: unknown, sub: string, tool: string, args: Record<string, unknown>, clientName: string, round: number) => {
    const elicitationId = randomUUID()
    const binding = bindingOf(sub, tool, args, elicitationId)
    challenges.set(elicitationId, { binding, sub, tool, round, used: false })
    const result: Record<string, unknown> = { resultType: 'input_required', inputRequests: confirmationForm(args, clientName, tool) }
    if (fake.switches.requestState === 'normal') result.requestState = JSON.stringify({ elicitationId, requestBinding: binding })
    if (fake.switches.requestState === 'number') result.requestState = 12345
    return rpcResult(id, result)
  }

  const sendMail = (req: IncomingMessage, res: ServerResponse, id: unknown, account: FakeAccount, tool: string, args: Record<string, unknown>) => {
    fake.sentMail.push({ tool, sub: account.sub, email: account.email, arguments: args })
    if (fake.switches.toolCall === 'drop_after_send') {
      // The mail went out; the answer never arrives.
      req.socket.destroy()
      return
    }
    const message = { id: random(12), threadId: random(12), labelIds: ['SENT'], viewUrl: 'https://mail.google.com/mail/u/0/#sent' }
    const result = { resultType: 'complete', content: [{ type: 'text', text: JSON.stringify(message) }], structuredContent: message }
    const otherId = typeof id === 'number' ? id + 1000 : `${String(id)}-other`
    switch (fake.switches.toolCall) {
      case 'wrong_id':
        return sendRpc(res, 200, rpcResult(otherId, result))
      case 'string_id':
        return sendRpc(res, 200, rpcError(String(id), -32602, 'Invalid params'))
      case 'duplicate_id':
      case 'fractional_id':
      case 'exponent_id': {
        // Written by hand: JSON.stringify cannot write these ids.
        const written =
          fake.switches.toolCall === 'duplicate_id'
            ? `"id":${JSON.stringify(otherId)},"id":${JSON.stringify(id)}`
            : fake.switches.toolCall === 'fractional_id'
              ? `"id":${String(id)}.0000000000000001`
              : `"id":${String(id)}e0`
        return send(res, 200, `{"jsonrpc":"2.0",${written},"error":{"code":-32602,"message":"Invalid params"}}`)
      }
      case 'oversized':
        // Chunked: no content-length, so only counting the bytes can stop it.
        res.writeHead(200, { 'content-type': 'application/json' })
        res.write(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"resultType":"complete","content":[{"type":"text","text":"`)
        for (let index = 0; index < 18; index++) res.write('x'.repeat(64 * 1024))
        res.end('"}]}}')
        return
      case 'stream':
        return streamAnswer(req, res, id, result)
      case 'oversized_stream': {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const progress = { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'x'.repeat(64 * 1024) } }
        for (let index = 0; index < 18; index++) res.write(`event: message\ndata: ${JSON.stringify(progress)}\n\n`)
        res.end(`event: message\ndata: ${JSON.stringify(rpcResult(id, result))}\n\n`)
        return
      }
      case 'stray_error_line': {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(`event: message\ndata: ${JSON.stringify(rpcError(otherId, -32602, 'Invalid params'))}\n\n`)
        res.end(`event: message\ndata: ${JSON.stringify(rpcResult(id, { resultType: 'complete', content: 'sent' }))}\n\n`)
        return
      }
      default:
        return sendRpc(res, 200, rpcResult(id, result))
    }
  }

  // The `stream` switch: one event stream with the chosen events, in order.
  const streamAnswer = async (req: IncomingMessage, res: ServerResponse, id: unknown, result: Record<string, unknown>) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const event = (data: string) => `event: message\ndata: ${data}\n\n`
    for (const step of fake.switches.stream) {
      // The client may have gone away during a pause.
      if (res.destroyed) return
      if (step === 'refusal') res.write(event(JSON.stringify(rpcError(id, -32602, 'Invalid params'))))
      if (step === 'success') res.write(event(JSON.stringify(rpcResult(id, result))))
      if (step === 'malformed') res.write(event('{"jsonrpc":"2.0","id":'))
      // One line feed, not two: the event is never finished.
      if (step === 'unfinished') res.write(`event: message\ndata: ${JSON.stringify(rpcResult(id, result))}\n`)
      // Long enough for the client to have handled what came before.
      if (step === 'pause') await new Promise((resolve) => setTimeout(resolve, 100))
      // Once what came before has left, the connection goes: no end of the chunked body.
      if (step === 'cut') return void res.write('', () => req.socket.destroy())
      if (step === 'open') return
    }
    res.end()
  }

  const toolsCall = (req: IncomingMessage, rec: RecordedRequest, res: ServerResponse, rpc: Record<string, unknown>) => {
    const id = rpc.id
    if (fake.switches.toolCall === 'status_421') {
      fake.switches.toolCall = 'normal'
      return send(res, 421, { error: { code: 421, message: 'Misdirected Request', status: 'MISDIRECTED' } })
    }
    const header = rec.headers.authorization ?? ''
    const access = header.startsWith('Bearer ') ? accessTokens.get(header.slice(7)) : undefined
    if (!access || access.expired || fake.switches.rejectAllTokens) {
      return send(res, 401, { error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } }, {
        'www-authenticate': 'Bearer realm="https://accounts.google.com/", error="invalid_token"',
      })
    }

    switch (fake.switches.toolCall) {
      case 'status_403':
        return send(res, 403, { error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } })
      case 'status_500':
        return send(res, 500, { error: { code: 500, message: 'Internal error encountered.', status: 'INTERNAL' } })
      case 'not_json':
        return send(res, 200, '<html><body>Something went wrong</body></html>')
      case 'redirect':
        res.writeHead(307, { location: `${fake.switches.redirectTo}/mcp/v1` })
        return res.end()
      case 'hang':
        return // never answers; stop() closes the socket
      case 'rpc_invalid_params':
        return sendRpc(res, 200, rpcError(id, -32602, 'Invalid params'))
      case 'error_result':
        return sendRpc(res, 200, rpcResult(id, { resultType: 'complete', isError: true, content: [{ type: 'text', text: 'Internal error while sending.' }] }))
      case 'user_denied':
        return sendRpc(res, 200, rpcResult(id, googleError('UserDeniedAction', DENIED_TEXT, 'FAILED_PRECONDITION', 400)))
      case 'admin_policy_block':
        return sendRpc(res, 200, rpcResult(id, googleError('AdminPolicyBlock', BLOCKED_TEXT, 'PERMISSION_DENIED', 403)))
      default:
        break
    }

    const params = (rpc.params ?? {}) as Record<string, unknown>
    const meta = (params._meta ?? {}) as Record<string, unknown>
    const tool = params.name
    const args = (params.arguments ?? {}) as Record<string, unknown>
    if (typeof tool !== 'string' || !toolList(0).some((item) => item.name === tool)) {
      return sendRpc(res, 200, rpcError(id, -32602, `Unknown tool: ${String(tool)}`))
    }
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      return sendRpc(res, 200, rpcError(id, -32602, 'Invalid arguments'))
    }
    const clientInfo = (meta['io.modelcontextprotocol/clientInfo'] ?? {}) as { name?: unknown }
    const clientName = typeof clientInfo.name === 'string' ? clientInfo.name : 'this app'
    const capabilities = (meta['io.modelcontextprotocol/clientCapabilities'] ?? {}) as { elicitation?: { form?: unknown } | null }
    // Google refuses a sending tool to a token without gmail.send, so a
    // sign-in that asked for too little is noticed.
    if (SENDING_TOOLS.has(tool) && !access.scope.split(' ').includes(GMAIL_SEND_SCOPE)) {
      return send(res, 403, { error: { code: 403, message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED' } }, {
        'www-authenticate': `Bearer realm="https://accounts.google.com/", error="insufficient_scope", scope="${GMAIL_SEND_SCOPE}"`,
      })
    }
    const sub = access.account.sub
    const preApproved = fake.standingApprovals.some((item) => item.sub === sub && item.tool === tool)
    const needsConfirmation = SENDING_TOOLS.has(tool) && fake.switches.confirmationRounds > 0 && !preApproved

    // The retry: requestState and inputResponses at the top of params.
    if (params.requestState !== undefined || params.inputResponses !== undefined) {
      let state: { elicitationId?: unknown; requestBinding?: unknown } = {}
      try {
        state = JSON.parse(String(params.requestState))
      } catch {
        // falls through to the refusal below
      }
      const found = typeof state.elicitationId === 'string' ? challenges.get(state.elicitationId) : undefined
      const bound =
        found !== undefined &&
        !found.used &&
        found.sub === sub &&
        found.tool === tool &&
        state.requestBinding === found.binding &&
        bindingOf(sub, tool, args, state.elicitationId as string) === found.binding
      if (found) found.used = true
      if (!bound) {
        // Google: "returns an invalid-parameter or failed-precondition error
        // instructing the client to retry without inputResponses".
        return sendRpc(res, 200, rpcError(id, -32602, 'Invalid requestState. Retry the call without inputResponses.'))
      }
      const responses = (params.inputResponses ?? {}) as Record<string, { action?: unknown; content?: Record<string, unknown> }>
      const answer = responses.approval_choice
      const choice = answer?.action === 'accept' ? answer.content?.approval_choice : undefined
      if (typeof choice !== 'string' || !CHOICES.includes(choice) || choice === 'DENY_ONCE') {
        // DENY_ONCE, decline and cancel all end the call this way.
        return sendRpc(res, 200, rpcResult(id, googleError('UserDeniedAction', DENIED_TEXT, 'FAILED_PRECONDITION', 400)))
      }
      if (choice !== 'ALLOW_ONCE') fake.standingApprovals.push({ sub, tool, choice })
      if (found.round < fake.switches.confirmationRounds) {
        return sendRpc(res, 200, challenge(id, sub, tool, args, clientName, found.round + 1))
      }
      return sendMail(req, res, id, access.account, tool, args)
    }

    if (needsConfirmation) {
      // Google requires form elicitation, declared as `elicitation: { form: {} }`.
      const form = typeof capabilities.elicitation === 'object' && capabilities.elicitation !== null ? capabilities.elicitation.form : undefined
      if (typeof form !== 'object' || form === null || Array.isArray(form)) {
        // The spec answers -32021 with HTTP 400. Google's guide shows the body, not the status.
        return send(
          res,
          400,
          rpcError(
            id,
            -32021,
            'Action could not be completed. This action requires user confirmation, which this client does not support. ' +
              'Use a client that supports form elicitation to perform this action.',
            { requiredCapabilities: { elicitation: { form: {} } } },
          ),
        )
      }
      return sendRpc(res, 200, challenge(id, sub, tool, args, clientName, 1))
    }
    return sendMail(req, res, id, access.account, tool, args)
  }

  // tools/list, with the `toolsList` and `toolsListPaging` switches.
  const toolsListAnswer = async (req: IncomingMessage, res: ServerResponse, message: Record<string, unknown>) => {
    const id = message.id
    if (fake.switches.toolsList === 'oversized') {
      res.writeHead(200, { 'content-type': 'application/json' })
      // A well-formed list, only too long.
      res.write(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"resultType":"complete","ttlMs":0,"cacheScope":"private","tools":[`)
      for (let index = 0; index < 18; index++) res.write(`${index === 0 ? '' : ','}{"name":"tool_${index}","description":"${'x'.repeat(64 * 1024)}","inputSchema":{"type":"object"}}`)
      res.end(']}}')
      return
    }
    const list = (tools: Record<string, unknown>[], nextCursor?: string) =>
      rpcResult(id, { resultType: 'complete', ttlMs: 0, cacheScope: 'private', tools, ...(nextCursor === undefined ? {} : { nextCursor }) })
    const event = (payload: unknown) => `event: message\ndata: ${JSON.stringify(payload)}\n\n`
    const tools = toolList(fake.switches.toolRevision)
    switch (fake.switches.toolsList) {
      case 'answer_then_cut':
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        return void res.write(event(list(tools)), () => req.socket.destroy())
      case 'answer_then_oversized': {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(event(list(tools)))
        const progress = { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'x'.repeat(64 * 1024) } }
        for (let index = 0; index < 18; index++) res.write(event(progress))
        return void res.end()
      }
      case 'two_answers':
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        return void res.end(event(list(tools)) + event(list(toolList(fake.switches.toolRevision + 1))))
      default:
        break
    }
    const paging = fake.switches.toolsListPaging
    if (paging !== null) {
      // The cursor names the page: none for the first, `page-2` for the second, and so on.
      const params = (message.params ?? {}) as { cursor?: unknown }
      const page = typeof params.cursor === 'string' ? Number(params.cursor.slice('page-'.length)) : 1
      const next = page < paging.pages ? `page-${page + 1}` : undefined
      const pageTools =
        page === 1 ? tools : [{ name: `filler_${page}`, description: 'x'.repeat(paging.padBytes), inputSchema: { type: 'object' } }]
      await new Promise((resolve) => setTimeout(resolve, paging.delayMs))
      if (res.destroyed) return
      return sendRpc(res, 200, list(pageTools, next))
    }
    // Google answers tools/list without a token.
    const answer = list(tools)
    const hold = toolsListHold
    toolsListHold = null
    if (hold === null) return sendRpc(res, 200, answer)
    return hold().then(() => sendRpc(res, 200, answer))
  }

  const mcp = (req: IncomingMessage, rec: RecordedRequest, res: ServerResponse) => {
    // Google's MCP servers are stateless and POST only.
    if (rec.method !== 'POST') return send(res, 405, { error: { code: 405, message: 'Method Not Allowed' } }, { allow: 'POST' })
    const rpc = rec.body
    if (typeof rpc !== 'object' || rpc === null || Array.isArray(rpc)) {
      return send(res, 400, rpcError(null, -32700, 'Parse error'))
    }
    const message = rpc as Record<string, unknown>
    const params = (message.params ?? {}) as Record<string, unknown>
    const meta = (params._meta ?? {}) as Record<string, unknown>
    const version = meta['io.modelcontextprotocol/protocolVersion']
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return send(res, 400, rpcError(message.id ?? null, -32600, 'Invalid Request'))
    }
    if (message.id === undefined) {
      // A notification: nothing to answer.
      res.writeHead(202)
      return res.end()
    }
    // Stateless 2026-07-28 only: every request names the version in _meta.
    if (version !== PROTOCOL_VERSION) {
      return send(res, 400, rpcError(message.id, -32022, 'Unsupported protocol version', { supported: [PROTOCOL_VERSION], requested: version ?? null }))
    }
    const header = rec.headers['mcp-protocol-version']
    if (header !== undefined && header !== PROTOCOL_VERSION) {
      return send(res, 400, rpcError(message.id, -32020, 'MCP-Protocol-Version header does not match the request'))
    }

    switch (message.method) {
      case 'server/discover':
        return sendRpc(
          res,
          200,
          rpcResult(message.id, {
            resultType: 'complete',
            ttlMs: 0,
            cacheScope: 'private',
            supportedVersions: [PROTOCOL_VERSION],
            capabilities: { tools: {} },
          }),
        )
      case 'tools/list':
        return toolsListAnswer(req, res, message)
      case 'tools/call':
        return toolsCall(req, rec, res, message)
      default:
        return sendRpc(res, 200, rpcError(message.id, -32601, `Method not found: ${message.method}`))
    }
  }

  // ---------------------------------------------------------------- routing

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', fake.baseUrl)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value
    }
    let body: unknown = raw === '' ? null : raw
    const type = headers['content-type'] ?? ''
    if (raw !== '' && type.includes('application/json')) {
      try {
        body = JSON.parse(raw)
      } catch {
        body = raw
      }
    } else if (raw !== '' && type.includes('application/x-www-form-urlencoded')) {
      body = Object.fromEntries(new URLSearchParams(raw))
    }
    const rec: RecordedRequest = {
      method: req.method ?? 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers,
      body,
    }
    fake.requests.push(rec)

    switch (url.pathname) {
      case '/mcp/v1':
        return mcp(req, rec, res)
      case '/.well-known/oauth-protected-resource/mcp/v1':
      case '/.well-known/oauth-protected-resource':
        return send(res, 200, {
          resource: fake.mcpUrl,
          authorization_servers: [fake.baseUrl],
          scopes_supported: ['https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.compose'],
          bearer_methods_supported: ['header'],
        })
      case '/.well-known/openid-configuration':
        return send(res, 200, discovery())
      case '/o/oauth2/v2/auth':
        return authorize(rec, res)
      case '/token':
        if (rec.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' })
        return token(rec, res)
      case '/oauth2/v3/certs':
        return send(res, 200, { keys: [jwk] })
      default:
        // Google has no /.well-known/oauth-authorization-server, and no dynamic client registration.
        return send(res, 404, { error: { code: 404, message: 'Not Found' } })
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'fake google failed' })
      else res.destroy()
    })
  })

  await new Promise<void>((resolve) => server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const shownHost = options.host === undefined || options.host === '0.0.0.0' ? '127.0.0.1' : options.host
  fake.baseUrl = options.publicUrl ?? `http://${shownHost}:${port}`
  fake.mcpUrl = `${fake.baseUrl}/mcp/v1`
  return fake
}

/**
 * Follows the authorization URL the way a browser would, without showing
 * anything: the fake's authorize endpoint redirects straight back. Returns the
 * query that Google sent to the redirect URI.
 */
export async function signIn(authorizationUrl: string): Promise<URLSearchParams> {
  const response = await fetch(authorizationUrl, { redirect: 'manual' })
  const location = response.headers.get('location')
  if (response.status !== 302 || location === null) throw new Error(`authorize answered ${response.status}`)
  return new URL(location).searchParams
}
