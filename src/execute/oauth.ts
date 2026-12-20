// The sign-in at Google, and the token store that the MCP SDK uses.
//
// The SDK runs OAuth: discovery, PKCE, the code exchange, refreshes, the
// check of `iss`. This file gives it an OAuthClientProvider: the place where
// it reads and saves the client, the tokens, the PKCE verifier and the
// discovery state. jose checks the id_token. Our code is glue.
//
// A provider is made for one job and thrown away:
// - `start`: begins a sign-in. Captures the verifier, the discovery state and
//   the authorization URL, which startConnect stores in `oauth_flows`.
// - `finish`: exchanges the code. The new tokens are only staged in memory;
//   finishConnect publishes them after it checked the id_token and the account.
// - `run`: serves the stored tokens to one call, and saves a refresh.
// See docs/design.md, "Connecting Google".

import { createHash, randomBytes } from 'node:crypto'
import {
  auth,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
} from '@modelcontextprotocol/client'
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose'
import { catalogueKind } from '../core/catalogue.ts'
import { errorName } from '../core/log.ts'
import { bumpPolicyVersion } from '../core/policy.ts'
import { associatedData, open, seal } from '../core/seal.ts'
import { ConnectError } from '../core/types.ts'
import { tx } from '../db.ts'
import { type ExecuteContext, loadConnection } from './context.ts'
import { createGuardedFetch } from './fetch.ts'
import { metadataMatches } from './google.ts'
import { ReauthRequiredError } from './outcome.ts'
import { publishTokens, type StoredTokens } from './vault.ts'

/** A sign-in must finish within this time. */
const FLOW_MINUTES = 10

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest()

/** The tokens we keep: no id_token, which is read once at the sign-in. */
function keptTokens(tokens: OAuthTokens): OAuthTokens {
  const { id_token: _idToken, ...kept } = tokens
  return kept
}

interface ProviderState {
  mode: 'start' | 'finish' | 'run'
  tokens?: OAuthTokens
  discovery?: OAuthDiscoveryState
  verifier?: string
  state?: string
  authorizationUrl?: URL
  /** Google refused the refresh token (invalid_grant). */
  refreshRefused: boolean
  /** Google refused our client (invalid_client): a configuration problem, not a reason to sign in again. */
  clientRefused: boolean
  /** In `run` mode: saves refreshed tokens. */
  persist?: (value: StoredTokens) => Promise<void>
  /**
   * In `run` mode: the stored tokens, if another run has saved newer ones of
   * the same generation since this run read them; else null.
   */
  reload?: () => Promise<StoredTokens | null>
  /** reload is tried once per run. */
  reloaded?: boolean
}

function createProvider(ctx: ExecuteContext, state: ProviderState): OAuthClientProvider {
  const google = ctx.config.google
  if (google === null) throw new ConnectError('not_configured', 'no Google OAuth client is configured')
  const redirectUrl = `${ctx.shared.appOrigin}/oauth/callback`
  const clientMetadata: OAuthClientMetadata = {
    client_name: 'tool-permit',
    redirect_uris: [redirectUrl],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }
  return {
    redirectUrl,
    clientMetadata,
    // Google has no dynamic registration: the client is the pre-registered one
    // from the configuration. There is no saveClientInformation, so the SDK
    // can never register a client of its own.
    clientInformation: () => ({ client_id: google.clientId, client_secret: google.clientSecret }),
    state: () => {
      state.state ??= randomBytes(32).toString('base64url')
      return state.state
    },
    tokens: () => state.tokens,
    saveTokens: async (tokens) => {
      // A refresh answer usually has no refresh token: keep the old one.
      // The id_token stays in memory for finishConnect to check; it is never stored.
      const merged = { ...tokens, refresh_token: tokens.refresh_token ?? state.tokens?.refresh_token }
      state.tokens = merged
      if (state.mode === 'run') await state.persist?.({ tokens: keptTokens(merged), discovery: state.discovery ?? null })
    },
    saveCodeVerifier: (verifier) => {
      state.verifier = verifier
    },
    codeVerifier: () => {
      if (state.verifier === undefined) throw new Error('no code verifier')
      return state.verifier
    },
    // What discovery returned must name exactly the pinned endpoints (see
    // google.ts). The SDK saves it before it uses any of them, so a document
    // that names another token endpoint or key list ends the sign-in here.
    // The guarded fetch enforces the same pins on every request anyway.
    saveDiscoveryState: (discovery) => {
      if (!discoveryMatches(ctx, discovery)) throw new Error('the authorization server names other endpoints')
      state.discovery = discovery
    },
    // We name the authorization server ourselves (see google.ts); the SDK
    // fetches its metadata from there. Stored state is checked again.
    discoveryState: () => {
      if (state.discovery === undefined) return { authorizationServerUrl: ctx.endpoints.authorizationServer }
      if (!discoveryMatches(ctx, state.discovery)) throw new Error('the stored discovery names other endpoints')
      return state.discovery
    },
    // Google documents no resource indicators (RFC 8707), so none is sent.
    validateResourceURL: async () => undefined,
    // The SDK calls this when the token endpoint refused (invalid_grant for
    // the tokens; invalid_client for the client, then the tokens), and then
    // tries once more with what tokens() gives.
    invalidateCredentials: async (scope) => {
      if (scope === 'client' || scope === 'all') state.clientRefused = true
      if (scope !== 'tokens' && scope !== 'all') return
      // Google refused our refresh token. If another run refreshed at the same
      // time and saved newer tokens (Google may rotate the refresh token, and
      // then refuses the old one), use those instead of giving up.
      if (state.mode === 'run' && !state.clientRefused && !state.reloaded && state.reload !== undefined) {
        state.reloaded = true
        const newer = await state.reload()
        if (newer !== null) {
          state.tokens = newer.tokens
          return
        }
      }
      state.refreshRefused = true
      state.tokens = undefined
    },
    redirectToAuthorization: (url) => {
      if (state.mode !== 'start') throw new ReauthRequiredError()
      state.authorizationUrl = url
    },
  }
}

/** Whether a discovery state is of our authorization server and names exactly the pinned endpoints. */
function discoveryMatches(ctx: ExecuteContext, discovery: OAuthDiscoveryState): boolean {
  return (
    String(discovery.authorizationServerUrl) === ctx.endpoints.authorizationServer &&
    metadataMatches(ctx.endpoints, discovery.authorizationServerMetadata)
  )
}

/** A token store for one call, backed by the vault. */
export function createRunProvider(
  ctx: ExecuteContext,
  stored: StoredTokens,
  persist: (value: StoredTokens) => Promise<void>,
  reload: () => Promise<StoredTokens | null>,
): { provider: OAuthClientProvider; state: ProviderState } {
  const state: ProviderState = {
    mode: 'run',
    tokens: stored.tokens,
    refreshRefused: false,
    clientRefused: false,
    persist,
    reload,
  }
  if (stored.discovery !== null) state.discovery = stored.discovery
  return { provider: createProvider(ctx, state), state }
}

/** Starts a sign-in: returns the URL that the owner's browser goes to. */
export async function startConnect(
  ctx: ExecuteContext,
  profile: string,
  connectionId: string,
  sessionId: string,
): Promise<{ authorizationUrl: string }> {
  const connection = await loadConnection(ctx.pool, profile, connectionId)
  const kind = connection === null ? null : catalogueKind(connection.kind, ctx.shared)
  if (connection === null || kind === null) throw new ConnectError('no_such_connection', 'no such connection')
  if (kind.auth !== 'oauth') throw new ConnectError('wrong_kind', 'this kind does not sign in')
  if (ctx.config.google === null) throw new ConnectError('not_configured', 'no Google OAuth client is configured')
  // The row must point at the catalogue's URL, so a sign-in never goes to another server.
  if (connection.url !== kind.url) throw new ConnectError('failed', 'the connection does not point at its tool server')

  const state: ProviderState = { mode: 'start', refreshRefused: false, clientRefused: false }
  const provider = createProvider(ctx, state)
  const guard = createGuardedFetch({ connectionUrl: connection.url, endpoints: ctx.endpoints })
  const scope = kind.scopes.join(' ')
  try {
    const result = await auth(provider, { serverUrl: connection.url, scope, fetchFn: guard.fetch })
    if (result !== 'REDIRECT') throw new Error('the SDK did not start a sign-in')
  } catch (error) {
    ctx.log.warn('execute.connect_start_failed', { profile, connection: connectionId, error: errorName(error) })
    throw new ConnectError('failed', 'could not start the sign-in')
  } finally {
    guard.close()
  }
  const url = state.authorizationUrl
  if (url === undefined || state.verifier === undefined || state.state === undefined || state.discovery === undefined) {
    throw new ConnectError('failed', 'could not start the sign-in')
  }
  // Exactly the catalogue's scopes, whatever the SDK or the tool server
  // suggested; a refresh token; and the consent screen every time, so Google
  // always hands one out.
  url.searchParams.set('scope', scope)
  url.searchParams.set('access_type', 'offline')
  url.searchParams.set('prompt', 'consent')
  url.searchParams.delete('resource')
  // The browser goes to the pinned authorization endpoint, and nowhere else.
  if (`${url.origin}${url.pathname}` !== ctx.endpoints.authorizationEndpoint || url.hash !== '') {
    throw new ConnectError('failed', 'unexpected authorization endpoint')
  }
  if (!discoveryMatches(ctx, state.discovery)) throw new ConnectError('failed', 'unexpected authorization server')

  const stateHash = sha256(state.state)
  const sealed = seal(
    ctx.config.vaultKey,
    JSON.stringify({ verifier: state.verifier, discovery: state.discovery }),
    associatedData.flow(profile, connectionId, stateHash.toString('hex')),
  )
  await ctx.pool.query(
    `INSERT INTO oauth_flows (state_hash, profile, connection_id, session_hash, sealed, expires_at)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp() + make_interval(mins => $6))`,
    [stateHash, profile, connectionId, sha256(sessionId), sealed, FLOW_MINUTES],
  )
  ctx.log.info('execute.connect_started', { profile, connection: connectionId })
  return { authorizationUrl: url.toString() }
}

/**
 * Finishes a sign-in with the query that Google sent back. Publishes the new
 * tokens only if the id_token checks out and names the connection's account
 * (or the connection has none yet). `refreshTools` runs afterwards.
 */
export async function finishConnect(
  ctx: ExecuteContext,
  profile: string,
  sessionId: string,
  query: URLSearchParams,
): Promise<{ connectionId: string }> {
  const google = ctx.config.google
  if (google === null) throw new ConnectError('not_configured', 'no Google OAuth client is configured')
  const stateText = query.get('state')
  if (stateText === null || stateText === '') throw new ConnectError('no_such_flow', 'no such sign-in')
  const stateHash = sha256(stateText)

  // The flow is used once: deleted here whatever happens next. It must be of
  // this profile and this session, and not expired by the database clock.
  const deleted = await ctx.pool.query<{ connection_id: string; sealed: Buffer }>(
    `DELETE FROM oauth_flows
      WHERE state_hash = $1 AND profile = $2 AND session_hash = $3 AND expires_at > clock_timestamp()
      RETURNING connection_id, sealed`,
    [stateHash, profile, sha256(sessionId)],
  )
  const flow = deleted.rows[0]
  if (deleted.rowCount !== 1 || flow === undefined) throw new ConnectError('no_such_flow', 'no such sign-in')
  const connectionId = flow.connection_id

  // Google said no (the owner cancelled, for example). Its error text is not
  // shown: in a mix-up attack it comes from someone else.
  const code = query.get('code')
  if (query.has('error') || code === null || code === '') {
    throw new ConnectError('provider_refused', 'Google did not grant access')
  }

  let saved: { verifier: string; discovery: OAuthDiscoveryState }
  try {
    saved = JSON.parse(
      open(ctx.config.vaultKey, flow.sealed, associatedData.flow(profile, connectionId, stateHash.toString('hex'))).toString('utf8'),
    )
  } catch {
    throw new ConnectError('no_such_flow', 'no such sign-in')
  }
  const connection = await loadConnection(ctx.pool, profile, connectionId)
  const kind = connection === null ? null : catalogueKind(connection.kind, ctx.shared)
  if (connection === null || kind === null) throw new ConnectError('no_such_connection', 'no such connection')
  if (kind.auth !== 'oauth') throw new ConnectError('wrong_kind', 'this kind does not sign in')
  if (connection.url !== kind.url) throw new ConnectError('failed', 'the connection does not point at its tool server')

  // Exchange the code. saveTokens only stages the tokens in `state`.
  const state: ProviderState = {
    mode: 'finish',
    verifier: saved.verifier,
    discovery: saved.discovery,
    refreshRefused: false,
    clientRefused: false,
  }
  const provider = createProvider(ctx, state)
  const guard = createGuardedFetch({ connectionUrl: connection.url, endpoints: ctx.endpoints })
  let identity: { sub: string; email: string | null }
  try {
    const iss = query.get('iss') ?? undefined
    const result = await auth(provider, { serverUrl: connection.url, authorizationCode: code, iss, fetchFn: guard.fetch })
    if (result !== 'AUTHORIZED' || state.tokens === undefined) throw new Error('no tokens')
    identity = await verifyIdToken(ctx, state, guard.fetch, google.clientId)
  } catch (error) {
    if (error instanceof ConnectError) throw error
    ctx.log.warn('execute.connect_finish_failed', { profile, connection: connectionId, error: errorName(error) })
    throw new ConnectError('failed', 'the sign-in did not finish')
  } finally {
    guard.close()
  }
  const tokens = state.tokens
  if (tokens.refresh_token === undefined) {
    // Without a refresh token the connection would stop working within the hour.
    throw new ConnectError('provider_refused', 'Google did not grant offline access')
  }
  // Google's consent screen lets a person untick a permission. A token
  // without the permission that the tools need would connect and then fail
  // every call, so the sign-in is refused instead. (`openid` and `email` are
  // not compared: Google reports them under other names. A token answer
  // without a `scope` means "as requested", by the OAuth standard.)
  if (typeof tokens.scope === 'string') {
    const granted = new Set(tokens.scope.split(' '))
    const missing = kind.scopes.filter((scope) => scope.startsWith('https://') && !granted.has(scope))
    if (missing.length > 0) {
      ctx.log.warn('execute.connect_scope_missing', { profile, connection: connectionId, missing: missing.length })
      throw new ConnectError('provider_refused', 'Google did not grant the permission that this connection needs')
    }
  }

  // Publish: one transaction, with the connection's row locked.
  const generation = await tx(ctx.pool, async (client) => {
    // The profile's row first, as every policy change does (src/core/policy.ts):
    // one lock order, so this cannot deadlock with a claim or with a change
    // made through the owner's API. A refusal below rolls the bump back.
    await bumpPolicyVersion(client, profile)
    const locked = await client.query<{ account_sub: string | null }>(
      'SELECT account_sub FROM connections WHERE id = $1 AND profile = $2 FOR UPDATE',
      [connectionId, profile],
    )
    const row = locked.rows[0]
    if (row === undefined) throw new ConnectError('no_such_connection', 'no such connection')
    // Once set, the account never changes: another account stores nothing,
    // and the old tokens stay as they were.
    if (row.account_sub !== null && row.account_sub !== identity.sub) {
      throw new ConnectError('other_account', 'this connection belongs to another Google account')
    }
    const updated = await client.query<{ generation: number }>(
      `UPDATE connections
          SET account_sub = $3, account = $4, status = 'connected', generation = generation + 1
        WHERE id = $1 AND profile = $2
        RETURNING generation`,
      [connectionId, profile, identity.sub, identity.email],
    )
    const next = updated.rows[0]?.generation
    if (next === undefined) throw new ConnectError('no_such_connection', 'no such connection')
    await publishTokens(client, ctx.config.vaultKey, profile, connectionId, next, {
      tokens: keptTokens(tokens),
      discovery: state.discovery ?? null,
    })
    return next
  }).catch((error: unknown) => {
    if (error instanceof ConnectError && error.code === 'other_account') {
      ctx.log.warn('execute.connect_other_account', { profile, connection: connectionId })
    }
    throw error
  })
  ctx.log.info('execute.connect_finished', { profile, connection: connectionId, generation })
  return { connectionId }
}

/** Checks the id_token with jose against the authorization server's keys and returns who signed in. */
async function verifyIdToken(
  ctx: ExecuteContext,
  state: ProviderState,
  fetch: (url: string | URL, init?: RequestInit) => Promise<Response>,
  clientId: string,
): Promise<{ sub: string; email: string | null }> {
  const idToken = state.tokens?.id_token
  if (idToken === undefined) throw new ConnectError('provider_refused', 'Google sent no id_token')
  // The pinned key list, not whatever discovery named (they must be equal anyway).
  const keys = createRemoteJWKSet(new URL(ctx.endpoints.jwksUri), { [customFetch]: fetch })
  const { payload } = await jwtVerify(idToken, keys, {
    issuer: ctx.endpoints.idTokenIssuers,
    audience: clientId,
    algorithms: ['RS256'],
    requiredClaims: ['sub', 'exp', 'iat'],
  })
  if (typeof payload.sub !== 'string' || payload.sub === '') throw new Error('no subject')
  return { sub: payload.sub, email: typeof payload.email === 'string' ? payload.email : null }
}
