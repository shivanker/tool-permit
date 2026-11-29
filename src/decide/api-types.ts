// The JSON shapes of the owner's API (/api/*). The web app's client
// (web/src/api.ts) is written against this file; keep the two in step.
//
// Conventions: times are ISO 8601 text. Hashes are lowercase hex. An error
// answer is `{ error: string, code?: string }` with a 4xx or 5xx status.
// 401 means signed out. 404 means there is no such thing in this profile.
// 409 means the thing was not in a state that allows the request (already
// decided, expired, changed): the app should load it again.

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
}

/** A call without its arguments and result. GET /api/calls → { calls: CallSummary[], nextBefore: string | null } */
export interface CallSummary {
  id: string
  /** The agent's name. */
  agent: string
  /** The connection's name. */
  connection: string
  /** The address of the account that the call acts as. */
  account: string | null
  /** The tool's name at the tool server, for example `send_message`. */
  tool: string
  /** Which card to show. */
  card: 'mail'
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
   * The exact arguments. For the `mail` card: `{ to, cc?, bcc?, subject, body }`.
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
  kind: 'gmail'
  /** The tool server's address. */
  url: string
  status: 'new' | 'connected' | 'needs_reauth'
  /** The address of the signed-in account. */
  account: string | null
  tools: ConnectionTool[]
  /** Changes of tool definitions that the owner has not acknowledged. */
  toolChanges: ToolChange[]
  createdAt: string
}
/** POST /api/connections */
export interface CreateConnectionBody {
  kind: 'gmail'
  name: string
}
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
  action: RuleAction
}
/** PUT /api/rules: makes the rule for this combination, or changes its action. */
export type RuleBody = Omit<Rule, 'id'>

/** POST /api/push/subscriptions: what PushSubscription.toJSON() gives. */
export interface PushSubscriptionBody {
  endpoint: string
  keys: { p256dh: string; auth: string }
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
