// The fetch that the execute module hands to the MCP SDK and to jose. Every
// request to Google goes through it, so the rules about where a token may go
// are enforced here, in one place, whatever the SDK decides to do:
//
// - Only https. Plain http only for the fake Google in tests, on localhost.
// - Only these exact URLs, no query strings, each with one method and one
//   content type (see ENDPOINT_RULES):
//     the connection's URL (the MCP endpoint): POST, JSON;
//     the pinned token endpoint: POST, a form;
//     the tool server's protected-resource metadata, the discovery documents
//     and the key list: GET, no body.
//   The rule is chosen by the URL, never by how the caller built the body,
//   so a form written as a string is held to the same rule as one written as
//   URLSearchParams.
// - The access token (`Authorization: Bearer`) goes to the connection's URL
//   and nowhere else. Client authentication (any other Authorization header)
//   goes to the token endpoint and nowhere else. The other endpoints get no
//   Authorization header.
// - Host, Cookie, Proxy-* and the connection-level headers a caller supplies
//   are dropped: Node derives Host and the TLS server name from the URL.
// - Anything else throws before it is sent.
// - No redirect is ever followed. A 3xx answer throws.
// - Each request is sent once, by http.ts, never by Node's global fetch
//   (which may send a request again by itself, after HTTP 421 for example).
//
// It also is the place where a request that carries the call is fenced: for a
// tools/call to the connection's URL it awaits `beforeSend` (the dispatch mark)
// immediately before sending, and sends nothing if that says no. And it
// records, for each such request, how far it got, which is what decides
// between `failed` and `unknown` afterwards (see outcome.ts).
//
// And it decides what the SDK may read from the MCP endpoint: the SDK never
// sees an answer from there until the answer is complete and verified. The
// guard reads the whole body (within the size limit and the deadline) and
// hands the SDK a new Response made of the same bytes only if the body ended
// normally and holds exactly one response with exactly the id that was sent
// (see answer.ts, and checkedAnswer below). Otherwise the request throws, and
// the SDK has seen nothing of it.

import { type AnswerProblem, checkEventStreamAnswer, checkJsonAnswer, type VerifiedAnswer } from './answer.ts'
import type { GoogleEndpoints } from './google.ts'
import { DeadlineError, type OnceProgress, sendOnce } from './http.ts'

/** A request that was not sent. `reason` is a short code for the outcome. */
export class NotSentError extends Error {
  readonly reason: string

  constructor(reason: string, options?: { cause?: unknown }) {
    super(`not sent: ${reason}`, options)
    this.reason = reason
  }
}

/**
 * An answer of the MCP endpoint that the SDK was not shown: it is not one
 * complete, verified response to the request (see answer.ts). The request
 * was sent and answered, so for a call this is `unknown`, with `problem` as
 * the error.
 */
export class AnswerRefusedError extends Error {
  readonly problem: AnswerProblem

  constructor(problem: AnswerProblem, options?: { cause?: unknown }) {
    super(`answer refused: ${problem}`, options)
    this.problem = problem
  }
}

/** A redirect that was refused. The request it answers was sent. */
export class RedirectRefusedError extends Error {
  readonly status: number

  constructor(status: number) {
    super(`redirect refused (HTTP ${status})`)
    this.status = status
  }
}

/** How far one request that carried the call got. */
export interface Attempt {
  /**
   * `in_flight` until an answer or an error arrives. `not_sent`: the
   * connection was never made. `error`: it broke, maybe after the request was
   * written.
   */
  state: 'in_flight' | 'not_sent' | 'answered' | 'error'
  /** The HTTP status, once answered. */
  status: number | null
  /** The JSON-RPC id of the tools/call this request carried, exactly as sent (a number or a string). */
  requestId: string | number
  /**
   * The response the guard verified and handed to the SDK, once there is
   * one: the only answer to this request that the SDK can have seen. Null
   * until then, and for an answer that carries none (a 401, a 500).
   */
  answer: VerifiedAnswer | null
}

export interface GuardOptions {
  /** The tool server's URL (the connection's `url`). */
  connectionUrl: string
  endpoints: GoogleEndpoints
  /** Awaited immediately before each request that carries the call. false: nothing is sent. */
  beforeSend?: () => Promise<boolean>
  /** Receives each request that carries the call, before it is sent. */
  onAttempt?: (attempt: Attempt) => void
  /**
   * Limits for all the MCP endpoint's answers together, from the creation of
   * the guard: their bodies add up to at most `maxBytes`, and the last of
   * them must be read within `deadlineMs`. Each request still has its own
   * limits too. Used for the pages of one tool list.
   */
  budget?: { maxBytes: number; deadlineMs: number }
}

export interface GuardedFetch {
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  /**
   * After this, every request throws, and requests still being sent or read
   * are ended. Called when a run has its outcome, so nothing late goes out.
   */
  close(): void
}

/**
 * Error codes that mean the connection was never made, so the request cannot
 * have been written: DNS, refused, unreachable, a certificate that does not
 * check out. Anything else (a reset, a closed socket, a timeout) may come
 * after the request was written. This is an allow-list: an unknown code is
 * not on it. The guard also requires that the connection was never made
 * (http.ts reports it), so a code on this list that came late still counts
 * as "may have been sent".
 */
const NOT_CONNECTED_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
])

/** Whether an error of a request is one of the codes that mean the connection was never made. */
export function isNotConnectedError(error: unknown): boolean {
  return errorCodes(error).some((code) => NOT_CONNECTED_CODES.has(code))
}

function errorCodes(error: unknown): string[] {
  const codes: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string') codes.push(code)
    current = current.cause
  }
  return codes
}

/**
 * The body as text. The SDK sends JSON text to the tool server and
 * URLSearchParams to the token endpoint; jose sends none. Anything else (a
 * stream, a Blob, bytes) is refused rather than guessed at.
 */
interface Body {
  type: 'text' | 'form'
  text: string
}

function bodyText(body: RequestInit['body']): Body | null {
  if (body === undefined || body === null) return null
  if (typeof body === 'string') return { type: 'text', text: body }
  if (body instanceof URLSearchParams) return { type: 'form', text: body.toString() }
  throw new NotSentError('policy_body')
}

/** The OAuth error codes the token endpoint may answer that the SDK acts on. Anything else is `server_error`. */
const OAUTH_ERROR_CODES = new Set([
  'invalid_grant',
  'invalid_client',
  'invalid_request',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
])

/**
 * The token endpoint's answer, with any error cut down to its code. The SDK
 * writes the provider's error_description, and for a body it cannot read the
 * raw body, to console.warn, past our logger; and a body that is not JSON
 * would end up in a SyntaxError's message. So the SDK only ever sees a
 * well-formed token answer or `{"error": "<code>"}`.
 */
async function minimalTokenAnswer(response: Response): Promise<Response> {
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  const object = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  const headers = { 'content-type': 'application/json' }
  if (response.ok && object !== null && object.error === undefined) {
    return new Response(text, { status: response.status, headers })
  }
  const error = typeof object?.error === 'string' && OAUTH_ERROR_CODES.has(object.error) ? object.error : 'server_error'
  // A 2xx that is not a token answer is an error all the same.
  const status = response.ok ? 502 : response.status
  return new Response(JSON.stringify({ error }), { status, headers })
}

function hasBearer(headers: Headers): boolean {
  return /^\s*bearer\s/i.test(headers.get('authorization') ?? '')
}

/**
 * What a POST body to the tool server's MCP endpoint is. The SDK writes it:
 * one JSON-RPC message. Refused before sending: a body that is not JSON
 * text (so a call can never slip past the dispatch fence), a batch (its
 * answers would have several ids to match), and a request whose id is not a
 * string or a number. `id` is the request's id, or null for a notification;
 * `call` says whether it is a tools/call.
 */
function mcpMessageOf(body: Body | null): { id: null; call: false; list: false } | { id: string | number; call: boolean; list: boolean } {
  if (body === null || body.type !== 'text') throw new NotSentError('policy_body')
  let parsed: unknown
  try {
    parsed = JSON.parse(body.text)
  } catch {
    throw new NotSentError('policy_body')
  }
  if (Array.isArray(parsed)) throw new NotSentError('policy_batch')
  if (typeof parsed !== 'object' || parsed === null) throw new NotSentError('policy_body')
  const message = parsed as { method?: unknown; id?: unknown }
  const call = message.method === 'tools/call'
  if (message.id === undefined && !call) return { id: null, call: false, list: false }
  if (typeof message.id !== 'string' && typeof message.id !== 'number') throw new NotSentError('policy_body')
  return { id: message.id, call, list: message.method === 'tools/list' }
}

/** The endpoints the guard knows. `document`: protected-resource metadata, discovery, the key list. */
type Endpoint = 'mcp' | 'token' | 'document'

interface EndpointRule {
  method: 'GET' | 'POST'
  /** The one content type of the body (its media type, lower case), or null for no body. */
  contentType: string | null
  /** Which Authorization header it may get: the access token, the client's credentials, or none. */
  authorization: 'bearer' | 'client' | 'none'
  /** The longest answer that is read. A longer one is treated like a broken one. */
  maxBytes: number
  /** The whole request, the reading of the answer included, must end within this time. */
  deadlineMs: number
}

const FORM_TYPE = 'application/x-www-form-urlencoded'
const KIB = 1024

/**
 * The limits. A tool's answer and the tool list get 1 MiB; OAuth answers,
 * discovery and the key list are a few KiB, so 64 KiB.
 *
 * The deadlines: the SDK's own timeout for an MCP request is 30 s, and fires
 * first; 35 s is the backstop that also covers the body. OAuth requests get
 * a few seconds, because a refresh is sent while the connection's refresh
 * lock is held, inside a transaction that Postgres ends after 15 s idle (see
 * upstream.ts): the token request (5 s) plus the protected-resource metadata
 * the SDK may fetch first (two URLs, 3 s each) stay below that.
 */
const ENDPOINT_RULES: Record<Endpoint, EndpointRule> = {
  mcp: { method: 'POST', contentType: 'application/json', authorization: 'bearer', maxBytes: 1024 * KIB, deadlineMs: 35_000 },
  token: { method: 'POST', contentType: FORM_TYPE, authorization: 'client', maxBytes: 64 * KIB, deadlineMs: 5_000 },
  document: { method: 'GET', contentType: null, authorization: 'none', maxBytes: 64 * KIB, deadlineMs: 3_000 },
}

/**
 * Where the SDK looks for the tool server's protected-resource metadata
 * (RFC 9728): under the MCP endpoint's path, then at the root of its origin.
 */
function resourceMetadataUrls(connection: URL): string[] {
  const path = connection.pathname.endsWith('/') ? connection.pathname.slice(0, -1) : connection.pathname
  return [`${connection.origin}/.well-known/oauth-protected-resource${path}`, `${connection.origin}/.well-known/oauth-protected-resource`]
}

/** The media type of the Content-Type header, in lower case, without parameters; null if there is none. */
function contentTypeOf(headers: Headers): string | null {
  const value = headers.get('content-type')
  if (value === null) return null
  return value.split(';')[0]!.trim().toLowerCase()
}

/**
 * Headers a caller may not set: Node writes them from the URL and the body
 * (Host also names the TLS server), and the others belong to the connection
 * or to a browser, not to a request we send.
 */
const DROPPED_HEADERS = new Set([
  'host',
  'cookie',
  'cookie2',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'content-length',
])

/** The caller's headers, without those Node or the connection decide. */
function callerHeaders(init: RequestInit['headers']): Headers {
  const headers = new Headers()
  new Headers(init).forEach((value, name) => {
    if (DROPPED_HEADERS.has(name) || name.startsWith('proxy-')) return
    headers.append(name, value)
  })
  return headers
}

/**
 * The statuses whose body is the answer to a request: 200, and 400 (a
 * JSON-RPC error sent with it). No other 2xx is one: 206 is a part of an
 * answer, 202 and 204 say that none will come on this response.
 */
const carriesAnswer = (status: number) => status === 200 || status === 400

/**
 * An answer of the MCP endpoint, read whole and checked, as a new Response
 * of the same bytes; or a throw, and then the SDK sees nothing of it.
 *
 * The body is read to its end first, so the size limit and the deadline
 * (http.ts) apply to all of it, and a body that breaks off is never handed
 * on. For a request with an id and a status whose body the SDK reads as the
 * answer (2xx, 400), the body must then be exactly one response with that id
 * (answer.ts): as JSON, or as a complete event stream for a 2xx answered as
 * `text/event-stream` (the SDK reads a 400's body as JSON whatever its
 * type). Any other content type of a 2xx is refused. A body that is not
 * UTF-8 is refused. The verified response is recorded on the attempt.
 *
 * The new Response says the content type that was checked, so the SDK reads
 * the body the same way. Other answers (401, 403, 500, ...) carry no answer
 * for the SDK to take; their bytes are handed on as they came.
 */
async function checkedAnswer(
  response: Response,
  requestId: string | number | null,
  attempt: Attempt | null,
): Promise<{ response: Response; bytes: number; answer: VerifiedAnswer | null }> {
  const { status, statusText } = response
  const type = contentTypeOf(response.headers)
  if (requestId !== null && status > 200 && status < 300) {
    // A request was sent and this is not its answer. Handing on a part of
    // one (206) could decide the call; waiting for one that will not come
    // (202, 204) only runs into the timeout.
    await response.body?.cancel().catch(() => {})
    throw new AnswerRefusedError('no_answer')
  }
  const answers = requestId !== null && carriesAnswer(status)
  const stream = answers && status !== 400 && type === 'text/event-stream'
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    // A stream that broke off (cut, too long, past the deadline) may have
    // held anything after the part that came; it decides nothing.
    if (stream) throw new AnswerRefusedError('stream_broken', { cause: error })
    throw error
  }
  const headers = new Headers(response.headers)
  let answer: VerifiedAnswer | null = null
  if (answers) {
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      throw new AnswerRefusedError(stream ? 'bad_event' : 'bad_response')
    }
    const json = status === 400 || type === 'application/json'
    if (!stream && !json) throw new AnswerRefusedError('bad_response')
    const check = stream ? checkEventStreamAnswer(text, requestId) : checkJsonAnswer(text, requestId)
    if (!check.ok) throw new AnswerRefusedError(check.problem)
    answer = check.answer
    if (attempt) attempt.answer = check.answer
    headers.set('content-type', stream ? 'text/event-stream' : 'application/json')
  }
  // A status without a body (204, 205) cannot be given one, even an empty one.
  const body = status === 204 || status === 205 ? null : bytes
  return { response: new Response(body, { status, statusText, headers }), bytes: bytes.byteLength, answer }
}

export function createGuardedFetch(options: GuardOptions): GuardedFetch {
  const connection = new URL(options.connectionUrl)
  const { endpoints } = options
  let closed = false
  // The continuation cursors that pages of the tool list have named so far.
  const listCursors = new Set<string>()
  // One per request sent, so that close() can end those still being read.
  const inflight = new Set<AbortController>()
  // What is left of the budget for the MCP endpoint's answers, if there is one.
  const budget = options.budget
    ? { bytesLeft: options.budget.maxBytes, deadlineMs: options.budget.deadlineMs, endsAt: Date.now() + options.budget.deadlineMs }
    : null

  // The exact URLs this guard sends to, each with its rule.
  const metadataUrls = resourceMetadataUrls(connection)
  const endpointOf = (url: URL): Endpoint | null => {
    const href = `${url.origin}${url.pathname}`
    if (href === `${connection.origin}${connection.pathname}`) return 'mcp'
    if (href === endpoints.tokenEndpoint) return 'token'
    if (metadataUrls.includes(href) || endpoints.discoveryUrls.includes(href) || href === endpoints.jwksUri) return 'document'
    return null
  }

  const check = (url: URL, method: string, headers: Headers, body: Body | null): Endpoint => {
    if (url.username !== '' || url.password !== '') throw new NotSentError('policy_credentials_in_url')
    const plainHttpAllowed =
      url.protocol === 'http:' &&
      endpoints.testOrigin !== null &&
      url.origin === endpoints.testOrigin &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
    if (url.protocol !== 'https:' && !plainHttpAllowed) throw new NotSentError('policy_not_https')
    // Nothing we send needs a query string, so nothing can hide in one.
    if (url.search !== '' || url.hash !== '') throw new NotSentError('policy_query')

    const endpoint = endpointOf(url)
    if (endpoint === null) throw new NotSentError('policy_endpoint')
    const rule = ENDPOINT_RULES[endpoint]

    // Who may get which credentials comes first, so that the reason names it.
    const authorization = headers.get('authorization')
    const bearer = hasBearer(headers)
    // The access token goes to the tool server's MCP endpoint and to nobody else.
    if (bearer && rule.authorization !== 'bearer') throw new NotSentError('policy_bearer_origin')
    // The client's credentials go to the token endpoint and nowhere else.
    if (authorization !== null && !bearer && rule.authorization !== 'client') throw new NotSentError('policy_credentials_endpoint')
    // A form (a code, a verifier, a refresh token, the client secret) only
    // to the token endpoint, however it was written.
    if (contentTypeOf(headers) === FORM_TYPE && endpoint !== 'token') throw new NotSentError('policy_credentials_endpoint')

    if (method !== rule.method) throw new NotSentError('policy_method')
    if (rule.contentType === null) {
      // A plain GET: no body, and nothing that claims to be one.
      if (body !== null || headers.has('content-type')) throw new NotSentError('policy_body')
    } else if (body === null || contentTypeOf(headers) !== rule.contentType) {
      throw new NotSentError('policy_body')
    }
    return endpoint
  }

  const guarded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (closed) throw new NotSentError('closed')
    // The SDK and jose pass a URL and an init. A Request object could carry a
    // body and headers we would not see the same way, so it is refused.
    if (input instanceof Request) throw new NotSentError('policy_request_object')
    const url = new URL(String(input))
    const headers = callerHeaders(init?.headers)
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = bodyText(init?.body)
    // As fetch would: a URLSearchParams body is a form unless the caller says otherwise.
    if (body !== null && body.type === 'form' && !headers.has('content-type')) {
      headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8')
    }
    const endpoint = check(url, method, headers, body)

    // The MCP endpoint: which request this is, and its id.
    const mcp = endpoint === 'mcp' ? mcpMessageOf(body) : null

    const rule = ENDPOINT_RULES[endpoint]
    let { maxBytes, deadlineMs } = rule
    if (mcp !== null && budget !== null) {
      const timeLeft = budget.endsAt - Date.now()
      if (timeLeft <= 0) throw new DeadlineError(budget.deadlineMs)
      maxBytes = Math.min(maxBytes, budget.bytesLeft)
      deadlineMs = Math.min(deadlineMs, timeLeft)
    }

    let attempt: Attempt | null = null
    if (mcp?.call) {
      if (options.beforeSend === undefined) throw new NotSentError('no_dispatch_fence')
      // The dispatch mark. It must be the last thing before the request goes out.
      if (!(await options.beforeSend())) throw new NotSentError('not_dispatched')
      if (closed) throw new NotSentError('closed')
      attempt = { state: 'in_flight', status: null, requestId: mcp.id, answer: null }
      options.onAttempt?.(attempt)
    }

    let response: Response
    const progress: OnceProgress = { connected: false }
    const ours = new AbortController()
    inflight.add(ours)
    const signal = init?.signal ? AbortSignal.any([init.signal, ours.signal]) : ours.signal
    try {
      response = await sendOnce(url, { method, headers, body: body?.text ?? null, signal, maxBytes, deadlineMs }, progress)
    } catch (error) {
      if (!progress.connected && isNotConnectedError(error)) {
        if (attempt) attempt.state = 'not_sent'
        throw new NotSentError('connect_failed', { cause: error })
      }
      if (attempt) attempt.state = 'error'
      throw error
    }

    if (attempt) {
      attempt.state = 'answered'
      attempt.status = response.status
    }
    // http.ts never follows a redirect; the 3xx comes back here and is refused.
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {})
      throw new RedirectRefusedError(response.status)
    }
    if (endpoint === 'token') return minimalTokenAnswer(response)
    if (mcp === null) return response
    const checked = await checkedAnswer(response, mcp.id, attempt)
    if (budget !== null) budget.bytesLeft -= checked.bytes
    if (mcp.list && checked.answer?.kind === 'result') {
      // A page of the tool list that names a cursor it or an earlier page
      // already named would go round in a circle. The SDK then stops and
      // returns what it has as if it were the whole list; here the list is
      // refused instead, so a part of a list is never stored as the list.
      const next = (checked.answer.result as { nextCursor?: unknown }).nextCursor
      if (next !== undefined) {
        if (typeof next !== 'string' || next === '' || listCursors.has(next)) throw new AnswerRefusedError('bad_response')
        listCursors.add(next)
      }
    }
    return checked.response
  }

  return {
    fetch: guarded,
    close: () => {
      closed = true
      // Requests that are still being sent or read end now. (Aborting one
      // that already finished does nothing.)
      for (const controller of inflight) controller.abort(new Error('the guard was closed'))
      inflight.clear()
    },
  }
}
