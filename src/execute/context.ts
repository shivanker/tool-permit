// What the parts of the execute module share: the context they run in, the
// connection row, and how an MCP client for a tool server is made.

import {
  type AuthProvider,
  Client,
  type FetchLike,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import type { ExecuteConfig, SharedConfig } from '../config.ts'
import type { Logger } from '../core/log.ts'
import type { Pool, Queryable } from '../db.ts'
import type { GoogleEndpoints } from './google.ts'

export interface ExecuteContext {
  pool: Pool
  log: Logger
  shared: SharedConfig
  /** The vault key and the Google client. Only this module has them. */
  config: ExecuteConfig
  endpoints: GoogleEndpoints
}

export interface ConnectionRow {
  id: string
  kind: string
  url: string
  status: 'new' | 'connected' | 'needs_reauth'
  account_sub: string | null
  account: string | null
  generation: number
  tools: { name: string; hash: string; definition: unknown }[]
  tools_fetched_at: Date | null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The connection, if it exists in this profile. A connection of another profile is null, like one that does not exist. */
export async function loadConnection(db: Queryable, profile: string, connectionId: string): Promise<ConnectionRow | null> {
  // Postgres would throw for a malformed uuid; that is "no such connection".
  if (!UUID.test(connectionId)) return null
  const result = await db.query<ConnectionRow>(
    `SELECT id, kind, url, status, account_sub, account, generation, tools, tools_fetched_at
       FROM connections WHERE id = $1 AND profile = $2`,
    [connectionId, profile],
  )
  return result.rows[0] ?? null
}

/** The version that Google's servers speak, and the only one we offer. */
export const PROTOCOL_VERSION = '2026-07-28'

/** What a caller of connectClient may watch, besides the result the SDK hands back. */
export interface ClientObserver {
  /** Every JSON-RPC message the SDK receives, before the SDK handles it. */
  message(message: unknown): void
  /**
   * Every error the transport reports. Among them: an event of a response
   * stream that does not parse, which the SDK reports here and then skips.
   */
  error(error: unknown): void
  /**
   * The SDK has handed on every event of a response stream and stopped
   * reading it (at its end, or because it broke). Not called for a JSON
   * answer, which the SDK reads whole before it hands on its message.
   */
  streamProcessed(): void
}

/**
 * A client for one request to a tool server. It speaks 2026-07-28 only and
 * declares form elicitation, as Google requires for send_message. The SDK's
 * automatic answering of forms is off: tool-permit hands each form to the
 * owner, and nothing answers it without them.
 */
export async function connectClient(
  url: string,
  fetch: FetchLike,
  authProvider?: AuthProvider | OAuthClientProvider,
  observer?: ClientObserver,
): Promise<Client> {
  const client = new Client(
    { name: 'tool-permit', version: '2' },
    {
      capabilities: { elicitation: { form: {} } },
      inputRequired: { autoFulfill: false },
      supportedProtocolVersions: [PROTOCOL_VERSION],
    },
  )
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch,
    authProvider,
    // No reconnects of a broken response stream: a request is sent once.
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    // A 403 asking for more scope is an error, not a reason to start a new sign-in.
    onInsufficientScope: 'throw',
    maxStepUpRetries: 0,
  })
  // Google's servers are stateless 2026-07-28 servers, so there is nothing to
  // negotiate: the client adopts that version without a server/discover round
  // trip. A server that disagreed would refuse each request with -32022.
  await client.connect(transport, {
    prior: { kind: 'modern', discover: { supportedVersions: [PROTOCOL_VERSION], capabilities: { tools: {} } } },
  })
  if (observer !== undefined) {
    // connect() installed the SDK's handlers; ours run first and hand on the
    // same message or error. Each answer the SDK acts on passes through here.
    const deliver = transport.onmessage
    transport.onmessage = (message) => {
      observer.message(message)
      deliver?.(message)
    }
    const report = transport.onerror
    transport.onerror = (error) => {
      observer.error(error)
      report?.(error)
    }
    // The SDK tells whoever sent a request when it has finished reading that
    // request's response stream; the client's request() does not pass that
    // on, so it is added to every send here (the resend after a 401 reuses
    // the same options).
    const send = transport.send.bind(transport)
    transport.send = (message, options) =>
      send(message, {
        ...options,
        onRequestStreamEnd: () => {
          options?.onRequestStreamEnd?.()
          observer.streamProcessed()
        },
      })
  }
  return client
}
