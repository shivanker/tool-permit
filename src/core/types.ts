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
  /** Fetches the tool server's tool list and records definitions that changed. */
  refreshTools(profile: string, connectionId: string): Promise<void>
  /** Deletes the connection's stored tokens. */
  forget(profile: string, connectionId: string): Promise<void>
}

/** The part of the executor that the submit module gets: agent-facing code can run a call and nothing else. */
export type Runner = Pick<Executor, 'run'>

/** A sign-in that could not start or finish. `code` is safe to show; it never holds a token. */
export class ConnectError extends Error {
  readonly code: 'not_configured' | 'no_such_connection' | 'no_such_flow' | 'other_account' | 'provider_refused' | 'failed'

  constructor(code: ConnectError['code'], message: string) {
    super(message)
    this.code = code
  }
}
