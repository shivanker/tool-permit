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

import type { GoogleEndpoints } from './google.ts'
import { type OnceProgress, sendOnce } from './http.ts'

/** A request that was not sent. `reason` is a short code for the outcome. */
export class NotSentError extends Error {
  readonly reason: string

  constructor(reason: string, options?: { cause?: unknown }) {
    super(`not sent: ${reason}`, options)
    this.reason = reason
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
  /**
   * The JSON-RPC id of the tools/call this request carried, exactly as sent
   * (a number or a string). Only an answer with exactly this id, of the same
   * type, can decide the outcome (see upstream.ts).
   */
  requestId: string | number
  /**
   * For an answer that came as an event stream: how its body ended, as read
   * through the guard's own wrapper of it (not as the SDK reports it).
   * `reading` until the last byte; `ended` when the body ended as HTTP says
   * a body ends; `broken` for anything else (the connection was cut, the
   * size limit or the deadline was passed, or the reader gave up). Null for
   * an answer that is not a stream, whose body the SDK reads whole before it
   * hands on a message.
   */
  stream: { state: 'reading' | 'ended' | 'broken' } | null
}

export interface GuardOptions {
  /** The tool server's URL (the connection's `url`). */
  connectionUrl: string
  endpoints: GoogleEndpoints
  /** Awaited immediately before each request that carries the call. false: nothing is sent. */
  beforeSend?: () => Promise<boolean>
  /** Receives each request that carries the call, before it is sent. */
  onAttempt?: (attempt: Attempt) => void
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

/**
 * The same bytes, handed on as the reader asks for them, with a record of how
 * the body ended: `ended` only when the source said it was done.
 */
function watchedBody(body: ReadableStream<Uint8Array>, watch: { state: 'reading' | 'ended' | 'broken' }): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: Awaited<ReturnType<typeof reader.read>>
      try {
        chunk = await reader.read()
      } catch (error) {
        watch.state = 'broken'
        controller.error(error)
        return
      }
      if (chunk.done) {
        watch.state = 'ended'
        controller.close()
      } else {
        controller.enqueue(chunk.value)
      }
    },
    cancel(reason) {
      if (watch.state === 'reading') watch.state = 'broken'
      return reader.cancel(reason)
    },
  })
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
 * What a POST body to the tool server is: not JSON text (refused at the MCP
 * endpoint, so that a call can never slip past the dispatch fence), a
 * tools/call with its id, or another message.
 */
function toolCallOf(body: Body | null): { kind: 'not_json' } | { kind: 'other' } | { kind: 'call'; id: string | number } {
  if (body === null || body.type !== 'text') return { kind: 'not_json' }
  let parsed: unknown
  try {
    parsed = JSON.parse(body.text)
  } catch {
    return { kind: 'not_json' }
  }
  const isCall = (message: unknown) => (message as { method?: unknown } | null)?.method === 'tools/call'
  // The SDK sends one message per request. A batch with a call in it would
  // have several ids to match; it is refused.
  if (Array.isArray(parsed)) {
    if (parsed.some(isCall)) throw new NotSentError('policy_batch')
    return { kind: 'other' }
  }
  if (!isCall(parsed)) return { kind: 'other' }
  const id = (parsed as { id?: unknown }).id
  if (typeof id !== 'string' && typeof id !== 'number') throw new NotSentError('policy_body')
  return { kind: 'call', id }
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

export function createGuardedFetch(options: GuardOptions): GuardedFetch {
  const connection = new URL(options.connectionUrl)
  const { endpoints } = options
  let closed = false
  // One per request sent, so that close() can end those still being read.
  const inflight = new Set<AbortController>()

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

    let callId: string | number | null = null
    if (endpoint === 'mcp') {
      // The MCP endpoint: the SDK sends JSON text, and nothing else is let
      // through, so a call can never slip past the dispatch fence.
      const toolCall = toolCallOf(body)
      if (toolCall.kind === 'not_json') throw new NotSentError('policy_body')
      if (toolCall.kind === 'call') callId = toolCall.id
    }

    let attempt: Attempt | null = null
    if (callId !== null) {
      if (options.beforeSend === undefined) throw new NotSentError('no_dispatch_fence')
      // The dispatch mark. It must be the last thing before the request goes out.
      if (!(await options.beforeSend())) throw new NotSentError('not_dispatched')
      if (closed) throw new NotSentError('closed')
      attempt = { state: 'in_flight', status: null, requestId: callId, stream: null }
      options.onAttempt?.(attempt)
    }

    let response: Response
    const progress: OnceProgress = { connected: false }
    const rule = ENDPOINT_RULES[endpoint]
    const ours = new AbortController()
    inflight.add(ours)
    const signal = init?.signal ? AbortSignal.any([init.signal, ours.signal]) : ours.signal
    try {
      response = await sendOnce(
        url,
        { method, headers, body: body?.text ?? null, signal, maxBytes: rule.maxBytes, deadlineMs: rule.deadlineMs },
        progress,
      )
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
    if (attempt && response.body !== null && contentTypeOf(response.headers) === 'text/event-stream') {
      // The answer to the call comes as a stream: upstream.ts decides only
      // once this stream has ended cleanly.
      const stream: NonNullable<Attempt['stream']> = { state: 'reading' }
      attempt.stream = stream
      return new Response(watchedBody(response.body, stream), { status: response.status, statusText: response.statusText, headers: response.headers })
    }
    return response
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
