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

import { type AuthProvider, auth, type Client, extractWWWAuthenticateParams, UnauthorizedError } from '@modelcontextprotocol/client'
import { catalogueKind, catalogueTool } from '../core/catalogue.ts'
import { errorName } from '../core/log.ts'
import { bumpPolicyVersion } from '../core/policy.ts'
import type { Outcome } from '../core/types.ts'
import { type Client as DbClient, tx } from '../db.ts'
import { type ClientObserver, connectClient, type ExecuteContext, loadConnection } from './context.ts'
import { type Attempt, createGuardedFetch, NotSentError } from './fetch.ts'
import { createRunProvider } from './oauth.ts'
import { ALLOW_ONCE, CONFIRMATION_KEY, classifyError, classifyResult, nextAnswer, type ServerAnswer } from './outcome.ts'
import { lockRefresh, lockTokenRevision, readTokens, saveRefresh, tokensCurrent, updateTokens } from './vault.ts'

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
  // While the SDK refreshes: the transaction that holds the connection's
  // refresh lock. The refresh is saved on it, before the lock is let go.
  let refreshTx: DbClient | null = null
  const { provider, state } = createRunProvider(
    ctx,
    stored.value,
    // A refresh is saved under the same generation and over the revision we
    // hold only. If the vault refuses it because the owner forgot the
    // connection or signed in again meanwhile, the refreshed token is not
    // used: this throws inside the SDK's refresh, before the second request,
    // so nothing more is sent.
    async (value) => {
      const { vaultKey } = ctx.config
      const saved =
        refreshTx === null
          ? await updateTokens(ctx.pool, vaultKey, profile, connectionId, generation, revision, value)
          : await saveRefresh(refreshTx, vaultKey, profile, connectionId, generation, revision, value)
      ctx.log.info('execute.token_refreshed', { profile, connection: connectionId, saved: saved.kind })
      if (saved.kind === 'saved') revision = saved.revision
      if (saved.kind === 'gone') throw new NotSentError('token_not_saved')
      // `stale`: another call saved a refresh of the same tokens first, and
      // its tokens stay stored. Ours came from Google just now for the same
      // connection and generation, so this call uses them; they are not
      // stored. (Under the refresh lock this does not happen; kept for a save
      // made without it.)
    },
    // Google refused our refresh token: newer tokens of the same generation,
    // if another call saved some. Read on the refresh lock's transaction when
    // there is one: that client is idle while Google answers, and the pool
    // may have no other to give (the runs waiting for the lock hold the rest).
    async () => {
      const current = await readTokens(refreshTx ?? ctx.pool, ctx.config.vaultKey, profile, connectionId)
      if (current === null || current.generation !== generation || current.revision <= revision) return null
      revision = current.revision
      ctx.log.info('execute.token_reloaded', { profile, connection: connectionId })
      return current.value
    },
  )

  // What the transport uses for the access token, and what it does after a
  // 401. The SDK's default for an OAuth provider (handleOAuthUnauthorized)
  // calls auth(), which refreshes and saves; this does the same, with the
  // connection's refresh lock held from before the refresh request until the
  // save has committed. Without it, two runs could refresh at once: Google
  // rotates the refresh token for the first, refuses the second, and the
  // second could mark the connection needs_reauth before the first has
  // saved the new token, which would then be lost.
  //
  // The lock is held in a transaction that is idle while the refresh request
  // is out. Postgres ends such a transaction after 15 s idle and gives up a
  // wait for the lock after 15 s (src/db.ts). The requests the SDK may send
  // here are bounded well below that by the guard's deadlines (fetch.ts: 5 s
  // for the token endpoint, 3 s per document), so the lock is held for at
  // most about 11 s and a waiting run gets it before its own 15 s pass. If a
  // limit is reached anyway, the transaction fails, nothing is saved, and the
  // call is `failed` (only the refused first request went out).
  const authProvider: AuthProvider = {
    token: async () => state.tokens?.access_token,
    onUnauthorized: async ({ response, serverUrl, fetchFn }) => {
      await tx(ctx.pool, async (client) => {
        await lockRefresh(client, connectionId)
        // Under the lock: if another run refreshed and saved since this run
        // read the tokens, use its tokens and send no refresh of our own.
        const current = await readTokens(client, ctx.config.vaultKey, profile, connectionId)
        if (current === null || current.generation !== generation) throw new NotSentError('generation_changed')
        if (current.revision !== revision) {
          revision = current.revision
          state.tokens = current.value.tokens
          ctx.log.info('execute.token_reloaded', { profile, connection: connectionId })
          return
        }
        refreshTx = client
        try {
          const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response)
          const result = await auth(provider, { serverUrl, resourceMetadataUrl, scope, fetchFn })
          if (result !== 'AUTHORIZED') throw new UnauthorizedError()
        } finally {
          refreshTx = null
        }
      })
    },
  }

  // What the tool server answered to the request we sent, kept as messages
  // arrive. Only an answer whose id is exactly that of our request counts,
  // not whatever the SDK settled the request with (it matches ids by
  // Number(id)); a response with another id, or a second answer, makes it
  // `foreign` (see nextAnswer in outcome.ts). Nothing else is kept.
  //
  // Also kept: the errors the transport reported while a stream answered the
  // call (an event that does not parse, which the SDK skips, or the stream
  // breaking), and whether the SDK has handed on every event of the stream
  // that answered the last request and stopped reading it.
  const seen: { answer: ServerAnswer; streamErrors: number; streamProcessed: boolean } = {
    answer: null,
    streamErrors: 0,
    streamProcessed: false,
  }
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
    onAttempt: (item) => {
      attempts.push(item)
      // A new request: whatever stream answered an earlier one is not its answer.
      seen.streamProcessed = false
      seen.streamErrors = 0
    },
  })

  const params: Record<string, unknown> = { name: request.tool, arguments: request.arguments }
  if (request.confirmation !== undefined) {
    params.requestState = request.confirmation.requestState
    // The only answer tool-permit ever sends.
    params.inputResponses = { [CONFIRMATION_KEY]: { action: 'accept', content: { [CONFIRMATION_KEY]: ALLOW_ONCE } } }
  }

  // Wakes the wait for the end of a stream (below) when something changed.
  let wake = () => {}
  // A foreign answer, or a stream that is over without an answer, ends the
  // SDK's wait at once.
  const stop = new AbortController()
  const observer: ClientObserver = {
    message: (message) => {
      seen.answer = nextAnswer(seen.answer, message, attempts.at(-1)?.requestId)
      if (seen.answer?.kind === 'foreign') stop.abort(new Error('a response with another id'))
      wake()
    },
    error: () => {
      if (attempts.at(-1)?.stream) seen.streamErrors += 1
      wake()
    },
    streamProcessed: () => {
      seen.streamProcessed = true
      if (seen.answer === null) stop.abort(new Error('the stream ended without an answer'))
      wake()
    },
  }

  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let outcome: Outcome
  let client: Client | null = null
  try {
    client = await connectClient(connection.url, guard.fetch, authProvider, observer)
    const deadline = Date.now() + timeoutMs
    let failure: { error: unknown } | null = null
    try {
      // allowInputRequired: Google's form comes back to us instead of being
      // answered by the SDK.
      await client.request({ method: 'tools/call', params } as never, { allowInputRequired: true, timeout: timeoutMs, signal: stop.signal })
    } catch (error) {
      failure = { error }
    }

    // The SDK settles the request with the first answer that matches. If
    // that answer came as an event stream, it is provisional until the
    // stream has ended: a second answer, an event that does not parse, or a
    // stream that breaks off may still follow it, and any of them makes the
    // call unknown. A JSON answer is complete once the SDK has it: the SDK
    // reads the whole body first.
    const last = attempts.at(-1)
    if (last?.stream && seen.answer !== null) {
      await new Promise<void>((resolve) => {
        const settled = () => seen.streamProcessed || seen.answer?.kind === 'foreign'
        if (settled()) return resolve()
        const finish = () => {
          clearTimeout(timer)
          wake = () => {}
          resolve()
        }
        const timer = setTimeout(finish, Math.max(0, deadline - Date.now()))
        wake = () => {
          if (settled()) finish()
        }
      })
    }
    const unclear = last?.stream ? streamProblem(last.stream.state, seen.streamProcessed, seen.streamErrors, seen.answer) : null

    const needsReauth = state.refreshRefused && !state.clientRefused
    if (seen.answer?.kind === 'foreign') outcome = { kind: 'unknown', error: 'foreign_response' }
    else if (unclear !== null) outcome = { kind: 'unknown', error: unclear }
    else if (failure === null) {
      // The SDK accepted an answer. Classify the raw result in the envelope
      // with our id: the SDK's decoded copy drops fields it does not expect.
      outcome = seen.answer?.kind === 'result' ? classifyResult(seen.answer.result) : { kind: 'unknown', error: 'bad_response' }
    } else {
      outcome = classifyError(failure.error, attempts, needsReauth, seen.answer)
      if (!(outcome.kind === 'failed' && outcome.error === 'not_dispatched')) {
        ctx.log.warn('execute.call_error', { profile, connection: connectionId, error: errorName(failure.error), attempts: attempts.length })
      }
    }
  } catch (error) {
    // The client could not be made, or something of ours broke above.
    // classifyError says `failed` only if no request carrying the call started.
    outcome = classifyError(error, attempts, state.refreshRefused && !state.clientRefused, seen.answer)
  } finally {
    // Nothing more goes out for this call, and nothing more is read, even if
    // the SDK still had a retry on its way.
    guard.close()
    await client?.close().catch(() => {})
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
 * Why an answer that came as a stream cannot be taken as it is, or null if
 * it can: the stream must have ended as HTTP says a body ends (read by the
 * guard, see fetch.ts), the SDK must have handed on all of it, and none of
 * its events may have failed to parse.
 */
function streamProblem(
  state: 'reading' | 'ended' | 'broken',
  processed: boolean,
  errors: number,
  answer: ServerAnswer,
): string | null {
  // The deadline came before the end (or the SDK gave up waiting first).
  if (!processed) return 'timeout'
  if (state !== 'ended') return 'stream_broken'
  if (errors > 0) return 'bad_event'
  if (answer === null) return 'no_answer'
  return null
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
