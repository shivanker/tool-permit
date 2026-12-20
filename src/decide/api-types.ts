// The JSON shapes of the owner's API (/api/*). The web app's client
// (web/src/api.ts) is written against this file; keep the two in step.
//
// Conventions: times are ISO 8601 text. Hashes are lowercase hex. An error
// answer is `{ error: string, code?: string }` with a 4xx or 5xx status.
// 401 means signed out. 404 means there is no such thing in this profile.
// 409 means the thing was not in a state that allows the request (already
// decided, expired, changed): the app should load it again.

import type { CatalogueKind, ConnectionKind } from '../core/catalogue.ts'
import type { Match } from '../core/patterns.ts'
import type { NormalisedRequest } from '../core/request.ts'
import type { CallStatus, RuleAction } from '../core/types.ts'

export interface ApiError {
  error: string
  code?: string
}

/** GET /api/me */
export interface Me {
  profile: string
  displayName: string
  passkeys: number
  /** Null if the deployment has no push keys. */
  vapidPublicKey: string | null
  /** The agents' origin, to show the address that an agent connects to: `<mcpOrigin>/mcp/<profile>`. */
  mcpOrigin: string
  /** A signed-in owner may add passkeys up to this many in total. */
  passkeyLimit: number
  /**
   * True if this session is fresh enough (made in the last 10 minutes) to add
   * a passkey. The login checks it again when the passkey is registered.
   */
  sessionFresh: boolean
}

/** A call without its arguments and result. GET /api/calls → { calls: CallSummary[], nextBefore: string | null } */
export interface CallSummary {
  id: string
  /** The agent's name. */
  agent: string
  /** The connection's name. */
  connection: string
  /** The address of the account that the call acts as, or the owner's label for the key. */
  account: string | null
  /** The tool's name at the tool server, for example `send_message`. */
  tool: string
  /** Which card to show. */
  card: 'mail' | 'request'
  /**
   * For the `request` card, where the request goes. Null for another card, if
   * the arguments are no longer kept, or if a rule denied the call.
   */
  request: { method: string; host: string; path: string } | null
  /** For the `request` card, the HTTP status that the service answered with, while the result is kept. */
  httpStatus: number | null
  status: CallStatus
  decidedBy: 'owner' | 'rule' | null
  decidedAt: string | null
  denyReason: string | null
  /** A short code for `failed` and `unknown`, for example `timeout`. */
  error: string | null
  createdAt: string
  expiresAt: string
  finishedAt: string | null
  /** True while an agent's request is being held for this call. */
  agentWaiting: boolean
}

/** The tool server's own confirmation form, while the call is `needs_confirmation`. */
export interface ConfirmationView {
  /** Must be sent back with the answer. */
  id: string
  /** The tool server's preview of the action. Plain text: never render it as Markdown or HTML. */
  message: string
  question: string
  /** The label for the allow button. */
  allowLabel: string
  /** 1 for the first form of this call, 2 for the next. */
  round: number
}

/** GET /api/calls/:id, and the answer of approve, deny and confirm. */
export interface CallDetail extends CallSummary {
  /** Must be sent back with an approval. */
  bindingHash: string
  /**
   * The exact arguments: MailArguments or RequestArguments, by the card.
   * Null if they are no longer kept, or if a rule denied the call.
   */
  arguments: Record<string, unknown> | null
  confirmation: ConfirmationView | null
  /** The tool result (`{ content, structuredContent?, isError? }`), if the call has one and it is still kept. */
  result: { content: unknown[]; structuredContent?: unknown; isError?: boolean } | null
  /** True if the call had a result that is no longer kept. */
  resultExpired: boolean
}

/** POST /api/calls/:id/approve */
export interface ApproveBody {
  bindingHash: string
}
/** POST /api/calls/:id/deny. `confirmationId` is needed when the call is `needs_confirmation`. */
export interface DenyBody {
  reason?: string
  confirmationId?: string
}
/** POST /api/calls/:id/confirm */
export interface ConfirmBody {
  confirmationId: string
  choice: 'ALLOW_ONCE'
}

/** GET /api/agents → { agents: Agent[] } */
export interface Agent {
  id: string
  name: string
  disabled: boolean
  createdAt: string
  /** The ids of the connections that the agent may use. */
  grants: string[]
}
/** POST /api/agents { name } → the key is in this answer and never again. */
export interface CreatedAgent {
  agent: Agent
  key: string
  /** The address to give the agent: `<mcpOrigin>/mcp/<profile>`. */
  mcpUrl: string
}
/** PUT /api/agents/:id/grants */
export interface GrantsBody {
  connectionIds: string[]
}

export interface ConnectionTool {
  /** The tool's name at the tool server. */
  name: string
  /** The name that agents see. */
  exposedAs: string
  /** The rule for all agents on this tool. */
  action: RuleAction
}
export interface ToolChange {
  id: string
  tool: string
  /** `changed`, `added` or `removed`. */
  kind: 'changed' | 'added' | 'removed'
  seenAt: string
}
/** GET /api/connections → { connections: Connection[] } */
export interface Connection {
  id: string
  name: string
  kind: ConnectionKind
  /** `oauth`: the owner signs in at the tool server. `key`: the owner stores a key of the service. */
  auth: CatalogueKind['auth']
  /** The address of the tool server, or of the service's API. */
  url: string
  status: 'new' | 'connected' | 'needs_reauth'
  /** The address of the signed-in account, or the owner's label for the key. */
  account: string | null
  tools: ConnectionTool[]
  /** Changes of tool definitions that the owner has not acknowledged. */
  toolChanges: ToolChange[]
  createdAt: string
}
/** POST /api/connections. A connection of a kind that uses a key starts with the rules that ship with the kind. */
export interface CreateConnectionBody {
  kind: ConnectionKind
  name: string
}
/**
 * PUT /api/connections/:id/key: stores the key and answers with the
 * connection, never with the key. The second form is for `aws`. `account` is
 * the owner's label for the key, shown on the card.
 */
export type KeyBody = { token: string; account?: string } | { accessKeyId: string; secretAccessKey: string; account?: string }
/** POST /api/connections/:id/connect → the browser goes to this address. */
export interface ConnectStarted {
  authorizationUrl: string
}
/** POST /api/oauth/finish. `query` is the query string of /oauth/callback, without the "?". */
export interface OAuthFinishBody {
  query: string
}

/** GET /api/rules → { rules: Rule[] }. A null field matches anything. */
export interface Rule {
  id: string
  agentId: string | null
  connectionId: string | null
  tool: string | null
  /**
   * RE2 patterns for the request that a call makes, each for the whole of its
   * part: `{ method?, host?, path?, query?, headers?, body? }`, at least one.
   * Null for a rule that says nothing about the request.
   */
  match: Match | null
  action: RuleAction
  /** For the owner: what the rule is for. At most 200 characters. */
  note: string | null
}
/**
 * PUT /api/rules. With `match: null`, makes the rule for this combination or
 * changes its action and note. With patterns, adds a rule: the connection is
 * of a kind that uses a key, and the tool is `request`.
 */
export type RuleBody = Omit<Rule, 'id'>
/** PUT /api/rules/:id. `match` is null exactly if the rule has no patterns. */
export type RuleChangeBody = Pick<Rule, 'match' | 'action' | 'note'>

/** POST /api/push/subscriptions: what PushSubscription.toJSON() gives. */
export interface PushSubscriptionBody {
  /** An https URL of the browser's push service. */
  endpoint: string
  keys: { p256dh: string; auth: string }
  /** Browsers put this in toJSON() (usually null). Accepted and not stored. */
  expirationTime?: number | null
}
/** DELETE /api/push/subscriptions */
export interface PushUnsubscribeBody {
  endpoint: string
}

/**
 * The JSON payload of a push message, which the service worker (web/public/sw.js)
 * shows as a notification. It names the agent, the connection and the tool,
 * never the arguments. `url` is a path of the app, for example `/calls/<id>`.
 */
export interface PushPayload {
  title: string
  body: string
  url: string
}

// ---------------------------------------------------------------------------
// Added with the server's routes.

/** The empty success answer: disable, enable, acknowledge, delete, push subscribe and unsubscribe. */
export interface OkAnswer {
  ok: true
}

/** POST /api/push/test: how many of this profile's devices the push service accepted the message for. */
export interface PushTestAnswer {
  sent: number
}

/** POST /api/oauth/finish: the connection that is now signed in. */
export interface OAuthFinished {
  connectionId: string
}

/** GET /api/calls */
export interface CallList {
  calls: CallSummary[]
  /** Pass as `before` to get the next page of history. Always null for `view=open`. */
  nextBefore: string | null
}
/** GET /api/agents */
export interface AgentList {
  agents: Agent[]
}
/** GET /api/connections */
export interface ConnectionList {
  connections: Connection[]
}
/** GET /api/rules */
export interface RuleList {
  rules: Rule[]
}

/**
 * `CallDetail.arguments` of a call on the `mail` card (the tool
 * `send_message`). Addresses are plain addresses, with no display name.
 */
export interface MailArguments {
  to: string[]
  cc?: string[]
  bcc?: string[]
  subject: string
  body: string
}

/**
 * `CallDetail.arguments` of a call on the `request` card: the request as it
 * is sent, `{ method, host, path, query, headers, body }`. `query` is escaped
 * text without the `?`, empty for none; `body` is null for none.
 */
export type RequestArguments = NormalisedRequest

/** GET /api/cron/daily (the daily job; needs the cron secret, not a session): what each step changed. */
export interface DailyJobAnswer {
  expired: number
  runnerStopped: number
  unknown: number
  results: number
  arguments: number
  oauthFlows: number
  setupTokens: number
  /** What the login's clean-up deleted, by kind. */
  login: Record<string, number>
}

/**
 * Codes that any route behind the session can give:
 * - `signed_out` (401): no valid session.
 * - `bad_origin` (403): a request other than GET without the app's Origin header.
 * - `not_json` (403): a request other than GET whose Content-Type is not application/json.
 * - `body_too_large` (413): the body is over 64 KiB.
 * - `invalid_json` (400): the body is not one JSON value, or a key repeats in an object.
 * - `invalid_body` (400): the body does not fit the route's schema (a missing or
 *   unknown field, a wrong type). `error` names the fields.
 * - `not_found` (404): no such id in this profile, or no such route.
 * A 500 answer is `{ error: 'internal error' }`, with no code.
 */
export type CommonErrorCode = 'signed_out' | 'bad_origin' | 'not_json' | 'body_too_large' | 'invalid_json' | 'invalid_body' | 'not_found'

/** The codes that a sign-in at the tool server's OAuth server, or storing a key, can end with. */
export type ConnectErrorCode =
  /** 409: the deployment has no OAuth client for this kind. */
  | 'not_configured'
  /** 404: the connection is gone. */
  | 'no_such_connection'
  /** 400: no sign-in of this session is waiting for this answer (expired, used, or started by another session). */
  | 'no_such_flow'
  /** 409: the account that signed in is not the one the connection belongs to. Nothing changed. */
  | 'other_account'
  /** 400: the OAuth server refused (for example the owner pressed "Cancel"). */
  | 'provider_refused'
  /** 409: a key for a kind that signs in, or a sign-in for a kind that uses a key. */
  | 'wrong_kind'
  /** 400: the key does not have the shape of this kind's keys. */
  | 'invalid_key'
  /** 400: the sign-in failed for another reason. Start again. */
  | 'failed'

/**
 * The codes of each route, besides CommonErrorCode. 409 means: load the
 * thing again, it is not in a state that allows the request.
 */
export interface RouteErrorCodes {
  'GET /api/me': never
  'GET /api/calls': never
  'GET /api/calls/:id': never
  /** 409 for each. `binding_mismatch`: the card on screen is not the call as stored; load it again. */
  'POST /api/calls/:id/approve': 'wrong_status' | 'expired' | 'binding_mismatch'
  /** 409 for each. `confirmation_mismatch`: the call shows another form (or none was named). */
  'POST /api/calls/:id/deny': 'wrong_status' | 'expired' | 'confirmation_mismatch'
  /** 409 for each. */
  'POST /api/calls/:id/confirm': 'wrong_status' | 'expired' | 'confirmation_mismatch'
  'GET /api/agents': never
  /** 409 for each. */
  'POST /api/agents': 'duplicate_name' | 'too_many_agents'
  'POST /api/agents/:id/disable': never
  'POST /api/agents/:id/enable': never
  /** 400: an id is not a connection of this profile. */
  'PUT /api/agents/:id/grants': 'unknown_connection'
  'GET /api/connections': never
  /** `unknown_kind` 400; the others 409. `too_many_rules`: there is no room for the rules that ship with the kind. */
  'POST /api/connections': 'unknown_kind' | 'duplicate_name' | 'too_many_connections' | 'too_many_rules'
  'POST /api/connections/:id/connect': ConnectErrorCode
  'PUT /api/connections/:id/key': ConnectErrorCode
  'POST /api/oauth/finish': ConnectErrorCode
  'POST /api/connections/:id/refresh-tools': ConnectErrorCode
  'POST /api/connections/:id/tool-changes/acknowledge': never
  'DELETE /api/connections/:id': never
  'GET /api/rules': never
  /** `too_many_rules` 409; the others 400. `invalid_match`: `error` names the part whose pattern is refused. */
  'PUT /api/rules':
    | 'unknown_agent'
    | 'unknown_connection'
    | 'unknown_tool'
    | 'tool_needs_connection'
    | 'match_needs_request'
    | 'invalid_match'
    | 'too_many_rules'
  /** 400 for each. `match_added_or_removed`: a rule with patterns keeps some, and one without gets none. */
  'PUT /api/rules/:id': 'invalid_match' | 'match_added_or_removed'
  'DELETE /api/rules/:id': never
  /** 409 for each. `endpoint_taken`: the endpoint is another profile's. */
  'POST /api/push/subscriptions': 'endpoint_taken' | 'too_many_subscriptions'
  'DELETE /api/push/subscriptions': never
  'POST /api/push/test': never
}

/** Every `code` that an error answer of /api can carry (the daily job's 401 is `unauthorized`). */
export type ApiErrorCode = CommonErrorCode | RouteErrorCodes[keyof RouteErrorCodes] | 'unauthorized'
