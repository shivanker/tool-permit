// The fetch that the execute module hands to the MCP SDK and to jose. Every
// request to Google goes through it, so the rules about where a token may go
// are enforced here, in one place, whatever the SDK decides to do:
//
// - Only https. Plain http only for the fake Google in tests, on localhost.
// - Only the connection's origin and Google's sign-in hosts.
// - A request with `Authorization: Bearer` goes to the connection's origin and
//   nowhere else. Anything else throws before it is sent.
// - No redirect is ever followed. A 3xx answer throws.
//
// It also is the place where a request that carries the call is fenced: for a
// tools/call to the connection's URL it awaits `beforeSend` (the dispatch mark)
// immediately before sending, and sends nothing if that says no. And it
// records, for each such request, how far it got, which is what decides
// between `failed` and `unknown` afterwards (see outcome.ts).

import type { GoogleEndpoints } from './google.ts'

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
   * The JSON-RPC error code in the answer's body, if the body is one. Read
   * from a copy of the body, so that a ProtocolError from the SDK can be told
   * apart from one the server sent.
   */
  rpcErrorCode: Promise<number | null>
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
  /** After this, every request throws. Called when a run has its outcome, so nothing late goes out. */
  close(): void
}

/**
 * Error codes that mean the connection was never made, so the request cannot
 * have been written: DNS, refused, unreachable, the connect timeout, TLS.
 * Anything else (a reset, a closed socket) may come after the request was
 * written. This is an allow-list: an unknown code is not on it.
 */
const NOT_CONNECTED_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
])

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

function hasBearer(headers: Headers): boolean {
  return /^\s*bearer\s/i.test(headers.get('authorization') ?? '')
}

/**
 * Whether a request body is a JSON-RPC tools/call. Null if the body is not a
 * JSON string, which the SDK always sends: such a POST to the tool server is
 * refused, so that a call can never slip past the dispatch fence.
 */
function isToolCall(body: unknown): boolean | null {
  if (typeof body !== 'string') return null
  try {
    const parsed = JSON.parse(body) as unknown
    const messages = Array.isArray(parsed) ? parsed : [parsed]
    return messages.some((message) => (message as { method?: unknown } | null)?.method === 'tools/call')
  } catch {
    return null
  }
}

/** The JSON-RPC error code in a JSON body or in the data lines of an SSE body, or null. */
async function rpcErrorCodeOf(response: Response): Promise<number | null> {
  const text = await response.text()
  const type = response.headers.get('content-type') ?? ''
  const candidates = type.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
    : [text]
  for (const candidate of candidates) {
    try {
      const code = (JSON.parse(candidate) as { error?: { code?: unknown } } | null)?.error?.code
      if (typeof code === 'number') return code
    } catch {
      // not JSON; try the next line
    }
  }
  return null
}

export function createGuardedFetch(options: GuardOptions): GuardedFetch {
  const connection = new URL(options.connectionUrl)
  const { endpoints } = options
  let closed = false

  const check = (url: URL, headers: Headers): void => {
    if (url.username !== '' || url.password !== '') throw new NotSentError('policy_credentials_in_url')
    const plainHttpAllowed =
      url.protocol === 'http:' &&
      endpoints.testOrigin !== null &&
      url.origin === endpoints.testOrigin &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
    if (url.protocol !== 'https:' && !plainHttpAllowed) throw new NotSentError('policy_not_https')
    const toConnection = url.origin === connection.origin
    if (!toConnection && !endpoints.oauthAllowed(url)) throw new NotSentError('policy_origin')
    // The access token goes to the tool server and to nobody else.
    if (hasBearer(headers) && !toConnection) throw new NotSentError('policy_bearer_origin')
  }

  const guarded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (closed) throw new NotSentError('closed')
    // The SDK and jose pass a URL and an init. A Request object could carry a
    // body and headers we would not see the same way, so it is refused.
    if (input instanceof Request) throw new NotSentError('policy_request_object')
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    check(url, headers)

    let carriesCall = false
    if ((init?.method ?? 'GET').toUpperCase() === 'POST' && url.origin === connection.origin) {
      const toolCall = isToolCall(init?.body)
      if (url.pathname === connection.pathname) {
        // The MCP endpoint: the SDK sends JSON text, and nothing else is let through.
        if (toolCall === null) throw new NotSentError('policy_body')
        carriesCall = toolCall
      } else if (toolCall === true) {
        // A call to another path of the tool server's origin: not ours.
        throw new NotSentError('policy_path')
      }
    }

    let attempt: Attempt | null = null
    if (carriesCall) {
      if (options.beforeSend === undefined) throw new NotSentError('no_dispatch_fence')
      // The dispatch mark. It must be the last thing before the request goes out.
      if (!(await options.beforeSend())) throw new NotSentError('not_dispatched')
      if (closed) throw new NotSentError('closed')
      attempt = { state: 'in_flight', status: null, rpcErrorCode: Promise.resolve(null) }
      options.onAttempt?.(attempt)
    }

    let response: Response
    try {
      response = await fetch(url, { ...init, headers, redirect: 'manual' })
    } catch (error) {
      if (errorCodes(error).some((code) => NOT_CONNECTED_CODES.has(code))) {
        if (attempt) attempt.state = 'not_sent'
        throw new NotSentError('connect_failed', { cause: error })
      }
      if (attempt) attempt.state = 'error'
      throw error
    }

    if (attempt) {
      attempt.state = 'answered'
      attempt.status = response.status
      // A copy of the body, read on the side; the SDK reads the original.
      attempt.rpcErrorCode = rpcErrorCodeOf(response.clone()).catch(() => null)
    }
    // Node's fetch with redirect: 'manual' hands back the 3xx itself.
    if ((response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect') {
      await response.body?.cancel().catch(() => {})
      throw new RedirectRefusedError(response.status)
    }
    return response
  }

  return {
    fetch: guarded,
    close: () => {
      closed = true
    },
  }
}
