// One call to the tool server: one tools/call request, or two only after an
// HTTP 401 (Google did not take the first; the SDK refreshes the token and
// sends again). Each request that carries the call is fenced by `beforeSend`,
// the dispatch mark, awaited immediately before the request goes out.
//
// The result is an Outcome, classified by outcome.ts. callTool never throws
// for anything the tool server or the network does.
//
// The run (claim, refresh the tool list, callTool with beforeSend = the
// dispatch mark, finish) is put together in index.ts.

import { catalogueKind, catalogueTool } from '../core/catalogue.ts'
import { errorName } from '../core/log.ts'
import { bumpPolicyVersion } from '../core/policy.ts'
import type { Outcome } from '../core/types.ts'
import { tx } from '../db.ts'
import { connectClient, type ExecuteContext, loadConnection } from './context.ts'
import { type Attempt, createGuardedFetch, NotSentError } from './fetch.ts'
import { createRunProvider } from './oauth.ts'
import { ALLOW_ONCE, answerTo, CONFIRMATION_KEY, classifyError, classifyResult } from './outcome.ts'
import { lockTokenRevision, readTokens, tokensCurrent, updateTokens } from './vault.ts'

const DEFAULT_TIMEOUT_MS = 30_000

export interface CallToolRequest {
  profile: string
  connectionId: string
  /** The connection's generation that the claim read. A token of another generation is not used. */
  generation: number
  /** The tool's name at the tool server. It must be in the catalogue. */
  tool: string
  /** The arguments exactly as approved. The retry after a confirmation must send the same ones. */
  arguments: Record<string, unknown>
  /**
   * Only for the retry after the owner allowed Google's form: the stored
   * requestState, sent back unchanged. The answer is always ALLOW_ONCE.
   */
  confirmation?: { key: string; requestState: string | null }
  /** Awaited immediately before each request that carries the call. If it returns false, nothing is sent. */
  beforeSend: () => Promise<boolean>
  /** Default 30 s. */
  timeoutMs?: number
}

export async function callTool(ctx: ExecuteContext, request: CallToolRequest): Promise<Outcome> {
  const { profile, connectionId } = request
  const outcome = await attempt(ctx, request).catch((error: unknown): Outcome => {
    // Something of ours broke, at a point we did not foresee. We cannot say
    // that nothing went out.
    ctx.log.error('execute.call_crashed', { profile, connection: connectionId, error: errorName(error) })
    return { kind: 'unknown', error: 'unexpected' }
  })
  ctx.log.info('execute.call_finished', {
    profile,
    connection: connectionId,
    tool: request.tool,
    outcome: outcome.kind,
    error: outcome.kind === 'failed' || outcome.kind === 'unknown' ? outcome.error : undefined,
  })
  return outcome
}

async function attempt(ctx: ExecuteContext, request: CallToolRequest): Promise<Outcome> {
  const { profile, connectionId, generation } = request
  const failed = (error: string): Outcome => ({ kind: 'failed', error })

  // Checks before anything is sent. Each failure here sends nothing.
  if (ctx.config.google === null) return failed('not_configured')
  const connection = await loadConnection(ctx.pool, profile, connectionId)
  if (connection === null) return failed('no_such_connection')
  const kind = catalogueKind(connection.kind, ctx.shared)
  if (kind === null || connection.url !== kind.url) return failed('connection_url')
  if (connection.status !== 'connected') return failed('not_connected')
  if (connection.generation !== generation) return failed('generation_changed')
  const tool = catalogueTool(kind, request.tool)
  if (tool === null) return failed('tool_not_in_catalogue')
  if (!tool.parse(request.arguments).ok) return failed('arguments_invalid')
  // The retry after a form: Google's key, and the requestState that the form carried.
  if (request.confirmation !== undefined) {
    const { key, requestState } = request.confirmation
    if (key !== CONFIRMATION_KEY || typeof requestState !== 'string' || requestState === '') return failed('bad_confirmation')
  }
  const stored = await readTokens(ctx.pool, ctx.config.vaultKey, profile, connectionId)
  if (stored === null) return failed('no_token')
  if (stored.generation !== generation) return failed('generation_changed')

  // The revision of the stored tokens that this run holds (see vault.ts).
  let revision = stored.revision
  const { provider, state } = createRunProvider(
    ctx,
    stored.value,
    // A refresh is saved under the same generation and over the revision we
    // hold only. If the vault refuses it because the owner forgot the
    // connection or signed in again meanwhile, the refreshed token is not
    // used: this throws inside the SDK's refresh, before the second request,
    // so nothing more is sent.
    async (value) => {
      const saved = await updateTokens(ctx.pool, ctx.config.vaultKey, profile, connectionId, generation, revision, value)
      ctx.log.info('execute.token_refreshed', { profile, connection: connectionId, saved: saved.kind })
      if (saved.kind === 'saved') revision = saved.revision
      if (saved.kind === 'gone') throw new NotSentError('token_not_saved')
      // `stale`: another call saved a refresh of the same tokens first, and
      // its tokens stay stored. Ours came from Google just now for the same
      // connection and generation, so this call uses them; they are not stored.
    },
    // Google refused our refresh token: newer tokens of the same generation, if another call saved some.
    async () => {
      const current = await readTokens(ctx.pool, ctx.config.vaultKey, profile, connectionId)
      if (current === null || current.generation !== generation || current.revision <= revision) return null
      revision = current.revision
      ctx.log.info('execute.token_reloaded', { profile, connection: connectionId })
      return current.value
    },
  )
  const attempts: Attempt[] = []
  const guard = createGuardedFetch({
    connectionUrl: connection.url,
    endpoints: ctx.endpoints,
    beforeSend: async () => {
      // Before each request (the first, and the one after a refresh): the
      // claimed generation must still be the stored one, and connected.
      if (!(await tokensCurrent(ctx.pool, profile, connectionId, generation))) throw new NotSentError('generation_changed')
      // The dispatch mark comes last.
      return request.beforeSend()
    },
    onAttempt: (item) => attempts.push(item),
  })

  const params: Record<string, unknown> = { name: request.tool, arguments: request.arguments }
  if (request.confirmation !== undefined) {
    params.requestState = request.confirmation.requestState
    // The only answer tool-permit ever sends.
    params.inputResponses = { [CONFIRMATION_KEY]: { action: 'accept', content: { [CONFIRMATION_KEY]: ALLOW_ONCE } } }
  }

  // Every JSON-RPC message the SDK receives, in order. The outcome is read
  // from the one whose id is exactly that of the request we sent, not from
  // whatever the SDK settled the request with (it matches ids by Number(id)).
  const received: unknown[] = []
  // A response with another id ends the wait at once: it decides nothing.
  const stop = new AbortController()
  const observe = (message: unknown) => {
    received.push(message)
    if (answerTo(received, attempts.at(-1)?.requestId)?.kind === 'foreign') stop.abort(new Error('a response with another id'))
  }

  let outcome: Outcome
  try {
    const client = await connectClient(connection.url, guard.fetch, provider, observe)
    try {
      // allowInputRequired: Google's form comes back to us instead of being
      // answered by the SDK.
      await client.request({ method: 'tools/call', params } as never, {
        allowInputRequired: true,
        timeout: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        signal: stop.signal,
      })
      // The SDK accepted an answer. Classify the raw result in the envelope
      // with our id: the SDK's decoded copy drops fields it does not expect.
      const answer = answerTo(received, attempts.at(-1)?.requestId)
      if (answer?.kind === 'result') outcome = classifyResult(answer.result)
      else if (answer?.kind === 'foreign') outcome = { kind: 'unknown', error: 'foreign_response' }
      else outcome = { kind: 'unknown', error: 'bad_response' }
    } finally {
      // Nothing more goes out for this call, even if the SDK still had a
      // retry on its way.
      guard.close()
      await client.close().catch(() => {})
    }
  } catch (error) {
    guard.close()
    const needsReauth = state.refreshRefused && !state.clientRefused
    outcome = classifyError(error, attempts, needsReauth, answerTo(received, attempts.at(-1)?.requestId))
    if (!(outcome.kind === 'failed' && outcome.error === 'not_dispatched')) {
      ctx.log.warn('execute.call_error', { profile, connection: connectionId, error: errorName(error), attempts: attempts.length })
    }
  }

  if (state.refreshRefused && !state.clientRefused) {
    // The outcome stands even if this fails; the next call finds no usable token again.
    await markNeedsReauth(ctx, profile, connectionId, generation, revision).catch((error: unknown) => {
      ctx.log.error('execute.needs_reauth_not_saved', { profile, connection: connectionId, error: errorName(error) })
    })
  }
  return outcome
}

/**
 * Google refused the refresh token: the connection needs a new sign-in. Only
 * if the connection still has the generation and the stored tokens are still
 * the revision this run held: tokens that another call saved meanwhile may
 * well work.
 */
async function markNeedsReauth(
  ctx: ExecuteContext,
  profile: string,
  connectionId: string,
  generation: number,
  revision: number,
): Promise<void> {
  const changed = await tx(ctx.pool, async (client) => {
    // The profile's lock first, as src/core/policy.ts asks. A bump without a
    // change below is harmless: only the lock matters to the claim.
    await bumpPolicyVersion(client, profile)
    // The connection locked like a sign-in and a saved refresh lock it, so none of them overlap.
    const locked = await client.query(
      `SELECT 1 FROM connections WHERE id = $1 AND profile = $2 AND generation = $3 AND status = 'connected' FOR UPDATE`,
      [connectionId, profile, generation],
    )
    if (locked.rowCount !== 1) return false
    const stored = await lockTokenRevision(client, profile, connectionId)
    if (stored === null || stored.generation !== generation || stored.revision !== revision) return false
    await client.query(`UPDATE connections SET status = 'needs_reauth' WHERE id = $1 AND profile = $2`, [connectionId, profile])
    return true
  })
  if (changed) ctx.log.warn('execute.needs_reauth', { profile, connection: connectionId, generation })
}
