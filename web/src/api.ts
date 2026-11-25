// The client for the tool-permit HTTP API (crates/tool-permit/src/api.rs).
// The browser sends the session cookie with each request.

export type Status = 'pending' | 'approved' | 'denied' | 'expired' | 'abandoned'

/** Something in a message that tool-permit does not know. */
export interface Extra {
  place: 'meta' | 'header'
  /** The `_meta` key, or the header name. */
  name: string
  /** The header value, or the `_meta` value as JSON text. */
  value: string
  /**
   * The size in bytes of the whole name and value, if a rule refused the
   * message and `name` and `value` have only the start of them.
   */
  full_size: number | null
}

/** The JSON type of an argument value. */
export type ArgumentKind = 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object'

/**
 * One top-level argument of a call. The browser never parses an argument
 * value: `text` is the string itself for a string, and the exact JSON text for
 * any other value. `key` is empty for arguments that are not an object, which
 * only an old request has.
 */
export interface Argument {
  /** The name of the argument. Null if the arguments are not an object. */
  key: string | null
  kind: ArgumentKind
  text: string
}

/**
 * What a call does. `input_responses` and `request_state` are for a call that
 * retries after the tool server asked for more input: `input_responses` is
 * the JSON text that the agent sent as its answers, and `request_state` is the
 * opaque text that the tool server gave. Both are plain text.
 */
export type Action =
  | {
      kind: 'call_tool'
      tool: string
      arguments: Argument[]
      input_responses: string | null
      request_state: string | null
    }
  | {
      kind: 'read_resource'
      uri: string
      input_responses: string | null
      request_state: string | null
    }
  | {
      kind: 'get_prompt'
      name: string
      arguments: Argument[]
      input_responses: string | null
      request_state: string | null
    }
  | {
      kind: 'message'
      method: string
      params: string | null
      extras: Extra[]
      /** The JSON-RPC id, as JSON text. */
      id: string | null
      /** For a reply: result or error. */
      part: string | null
      /**
       * The size in bytes of the whole `params`, if a rule refused the message
       * and `params` has only the start of it.
       */
      params_size: number | null
      /** The same for `id`. */
      id_size: number | null
      /** How many unknown entries a refused message had besides `extras`. */
      extras_omitted: number
    }
  | {
      /** A call that a rule refused, with params too big to keep. */
      kind: 'shortened_call'
      method: string
      /** The tool or prompt name, if it was short enough to keep whole. */
      name: string | null
      /** The start of the params as JSON text. */
      params: string
      /** The size in bytes of the whole of that JSON text. */
      params_size: number
    }

/** A tool call that an agent made, as the API shows it. */
export interface ToolRequest {
  id: number
  agent: string | null
  server: string | null
  action: Action
  /** The MCP session ID, if the client has a session. */
  session: string | null
  status: Status
  /** The owner's reason for a denial. */
  reason: string | null
  /** The rule of the policy that decided the request, if no owner did. */
  rule: string | null
  /**
   * What the tool server asked before the agent sent this call: the JSON text
   * of its `inputRequests`, if tool-permit saw it. Plain text.
   */
  question: string | null
  created: string
  finished: string | null
  /** The tool result, after the tool ran. */
  result: unknown
}

export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    // The API accepts decisions only as JSON, which blocks cross-site forms.
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) {
    const error = await response
      .json()
      .then((json: { error?: string }) => json.error)
      .catch(() => undefined)
    throw new ApiError(response.status, error ?? `${response.status} ${response.statusText}`)
  }
  if (response.status === 204) {
    return undefined as T
  }
  return (await response.json()) as T
}

export const api = {
  session: () => call<void>('GET', '/api/session'),
  login: (token: string) => call<void>('POST', '/api/login', { token }),
  logout: () => call<void>('POST', '/api/logout', {}),
  pending: () => call<ToolRequest[]>('GET', '/api/requests?status=pending'),
  recent: (limit = 100) => call<ToolRequest[]>('GET', `/api/requests?limit=${limit}`),
  request: (id: number) => call<ToolRequest>('GET', `/api/requests/${id}`),
  approve: (id: number) => call<ToolRequest>('POST', `/api/requests/${id}/approve`, {}),
  deny: (id: number, reason: string) =>
    call<ToolRequest>('POST', `/api/requests/${id}/deny`, { reason }),
  pushStatus: () => call<{ key: string; devices: number }>('GET', '/api/push'),
  subscribe: (subscription: PushSubscriptionJSON) =>
    call<void>('POST', '/api/push/subscriptions', subscription),
  unsubscribe: (endpoint: string) => call<void>('DELETE', '/api/push/subscriptions', { endpoint }),
  pushTest: () => call<{ sent: number }>('POST', '/api/push/test', {}),
  signInCode: () =>
    call<{ code: string; expires_in_seconds: number }>('POST', '/api/sign-in-codes', {}),
  gatewayConfig: () =>
    call<{ checked: boolean; problems: string[] }>('GET', '/api/gateway-config'),
}

const RECONNECT_MS = 5_000

/**
 * Calls `onChange` when a request changes, and each time the stream opens
 * (events can be lost while the stream is down). Returns a function that
 * closes the stream.
 */
export function followChanges(onChange: () => void, onError: () => void): () => void {
  let source: EventSource | undefined
  let retry: number | undefined
  let stopped = false

  function connect() {
    const current = new EventSource('/api/events')
    source = current
    for (const name of ['open', 'created', 'finished', 'result', 'resync']) {
      current.addEventListener(name, onChange)
    }
    current.addEventListener('error', () => {
      onError()
      // The browser reconnects by itself after a network error, but not
      // after an HTTP error such as a restart behind a proxy.
      if (current.readyState === EventSource.CLOSED && !stopped) {
        retry = window.setTimeout(connect, RECONNECT_MS)
      }
    })
  }

  connect()
  return () => {
    stopped = true
    window.clearTimeout(retry)
    source?.close()
  }
}
