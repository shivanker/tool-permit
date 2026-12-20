// The types that the three modules share. See docs/design.md.

import type { SharedConfig } from '../config.ts'
import type { Pool } from '../db.ts'
import type { Logger } from './log.ts'

/** What a rule says about a call. */
export type RuleAction = 'allow' | 'ask' | 'deny'

/** The states of a call. The table of transitions is in docs/design.md. */
export type CallStatus =
  | 'pending'
  | 'approved'
  | 'running'
  | 'needs_confirmation'
  | 'succeeded'
  | 'failed'
  | 'denied'
  | 'expired'
  | 'unknown'

/** A call in one of these states never changes again. */
export const FINAL_STATUSES: readonly CallStatus[] = ['succeeded', 'failed', 'denied', 'expired', 'unknown']
/** A call in one of these states counts towards an agent's limits and shows in the owner's queue. */
export const OPEN_STATUSES: readonly CallStatus[] = ['pending', 'approved', 'running', 'needs_confirmation']

export function isFinal(status: CallStatus): boolean {
  return FINAL_STATUSES.includes(status)
}

/** What every module gets. It holds no vault key. */
export interface Deps {
  config: SharedConfig
  pool: Pool
  log: Logger
  /**
   * Tells the host that `work` must be allowed to finish although the answer
   * to the request has gone out. On Vercel this is `waitUntil`: without it an
   * instance can be frozen as soon as it has answered. On a plain Node server
   * nothing needs doing, so it is optional.
   */
  background?: (work: Promise<unknown>) => void
}

/**
 * The execute module, as the other two see it. It is the only code that reads
 * the vault key. None of its methods throws for a failure of the tool server:
 * such a failure is stored on the call or on the connection.
 */
export interface Executor {
  /**
   * Claims an approved call, sends it to the tool server once, and stores the
   * outcome. Does nothing if the call is not `approved` (another runner took
   * it, or it is not approved yet).
   */
  run(profile: string, callId: string): Promise<void>
  /** Starts a sign-in at the tool server's OAuth server. `sessionId` is the owner session that asked. */
  startConnect(profile: string, connectionId: string, sessionId: string): Promise<{ authorizationUrl: string }>
  /** Finishes a sign-in with the query that the OAuth server sent back. Throws ConnectError if it cannot. */
  finishConnect(profile: string, sessionId: string, query: URLSearchParams): Promise<{ connectionId: string }>
  /**
   * Stores the key of an API connection and makes it `connected`. `account` is
   * the owner's label for it. Throws ConnectError if it cannot.
   */
  setKey(profile: string, connectionId: string, key: ApiKeyInput, account: string | null): Promise<void>
  /** Fetches the tool server's tool list and records definitions that changed. */
  refreshTools(profile: string, connectionId: string): Promise<void>
  /** Deletes the connection's stored tokens or key. */
  forget(profile: string, connectionId: string): Promise<void>
}

/** The part of the executor that the submit module gets: agent-facing code can run a call and nothing else. */
export type Runner = Pick<Executor, 'run'>

/** A key that the owner stores for an API connection: a token, or for AWS an access key. */
export type ApiKeyInput = { token: string } | { accessKeyId: string; secretAccessKey: string }

/** A sign-in that could not start or finish, or a key that was not stored. `code` is safe to show; it never holds a token or a key. */
export class ConnectError extends Error {
  readonly code:
    | 'not_configured'
    | 'no_such_connection'
    | 'no_such_flow'
    | 'other_account'
    | 'provider_refused'
    /** A key for a kind that signs in, or a sign-in for a kind that uses a key. */
    | 'wrong_kind'
    /** The key does not have the shape of this kind's keys. */
    | 'invalid_key'
    | 'failed'

  constructor(code: ConnectError['code'], message: string) {
    super(message)
    this.code = code
  }
}

/** A tool result as MCP defines it: what a tool server returned, and what an agent gets. */
export interface ToolResult {
  content: unknown[]
  structuredContent?: unknown
  isError?: boolean
  /** Set only on an answer to an agent (src/submit/answers.ts). A tool server's own is never passed on. */
  _meta?: Record<string, unknown>
}

/**
 * The tool server's confirmation form (Google's "Allow once?"), reduced to what
 * tool-permit understands. A form of any other shape is not a Confirmation:
 * the call becomes `unknown`.
 */
export interface Confirmation {
  /** The key of the input request, and of the answer. For Google: `approval_choice`. */
  key: string
  /** The tool server's own preview of the action. Shown as plain text. */
  message: string
  /** The tool server's question, for example "Allow X to use send_message for these recipients?". */
  question: string
  /** The tool server's label for the only choice that tool-permit can send, `ALLOW_ONCE`. */
  allowLabel: string
  /** Opaque. Sent back unchanged with the answer. Null if the tool server gave none. */
  requestState: string | null
}

/**
 * How one attempt to run a call ended. The execute module classifies; the
 * call store (src/core/calls.ts) stores. `failed` means that nothing can have
 * been sent, and the list of such cases is an allow-list (docs/design.md).
 * `error` is a short code such as `timeout` or `http_502`: never arguments,
 * results or tokens.
 */
export type Outcome =
  /** `httpStatus`: for a request of an API connection, the status the service answered with. */
  | { kind: 'succeeded'; result: ToolResult; httpStatus?: number }
  | { kind: 'failed'; error: string; needsReauth?: boolean }
  /** `result` is the tool server's own error result, if it gave one. */
  | { kind: 'unknown'; error: string; result?: ToolResult }
  /** `expiresAt` is set if the tool server said when its challenge ends. */
  | { kind: 'needs_confirmation'; confirmation: Confirmation; expiresAt?: Date }
