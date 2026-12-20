// The client for the owner's API (/api/*). The types are a copy of
// src/decide/api-types.ts and src/core/types.ts: the web app is its own
// package and does not import from the server. Keep the two in step.
//
// The session is an HttpOnly cookie that the browser sends by itself; this
// code never sees it. Conventions of the API: 401 means signed out, 404 means
// no such thing in this profile, 409 means "it changed, load it again".

// ---- Copied from src/core/types.ts -----------------------------------------

export type RuleAction = 'allow' | 'ask' | 'deny'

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

export const FINAL_STATUSES: readonly CallStatus[] = ['succeeded', 'failed', 'denied', 'expired', 'unknown']

export function isFinal(status: CallStatus): boolean {
  return FINAL_STATUSES.includes(status)
}

// ---- Copied from src/decide/api-types.ts -----------------------------------

export interface ApiErrorBody {
  error: string
  code?: string
}

export interface Me {
  profile: string
  displayName: string
  passkeys: number
  vapidPublicKey: string | null
  mcpOrigin: string
}

export interface CallSummary {
  id: string
  agent: string
  connection: string
  account: string | null
  tool: string
  card: 'mail' | 'request'
  request: { method: string; host: string; path: string } | null
  httpStatus: number | null
  status: CallStatus
  decidedBy: 'owner' | 'rule' | null
  decidedAt: string | null
  denyReason: string | null
  error: string | null
  createdAt: string
  expiresAt: string
  finishedAt: string | null
  agentWaiting: boolean
}

export interface ConfirmationView {
  id: string
  /** Plain text: never render it as Markdown or HTML. */
  message: string
  question: string
  allowLabel: string
  round: number
}

export interface CallDetail extends CallSummary {
  bindingHash: string
  arguments: Record<string, unknown> | null
  confirmation: ConfirmationView | null
  result: { content: unknown[]; structuredContent?: unknown; isError?: boolean } | null
  resultExpired: boolean
}

export interface Agent {
  id: string
  name: string
  disabled: boolean
  createdAt: string
  grants: string[]
}

export interface CreatedAgent {
  agent: Agent
  key: string
  mcpUrl: string
}

export interface ConnectionTool {
  name: string
  exposedAs: string
  action: RuleAction
}

export interface ToolChange {
  id: string
  tool: string
  kind: 'changed' | 'added' | 'removed'
  seenAt: string
}

export type ConnectionKind = 'gmail' | 'github' | 'vercel' | 'cloudflare' | 'aws'

export type KeyBody = { token: string; account?: string } | { accessKeyId: string; secretAccessKey: string; account?: string }

export interface Connection {
  id: string
  name: string
  kind: ConnectionKind
  auth: 'oauth' | 'key'
  url: string
  status: 'new' | 'connected' | 'needs_reauth'
  account: string | null
  tools: ConnectionTool[]
  toolChanges: ToolChange[]
  createdAt: string
}

/** The parts of a request that a rule can have a pattern for. */
export const MATCH_FIELDS = ['method', 'host', 'path', 'query', 'headers', 'body'] as const
export type Match = Partial<Record<(typeof MATCH_FIELDS)[number], string>>

export interface Rule {
  id: string
  agentId: string | null
  connectionId: string | null
  tool: string | null
  match: Match | null
  action: RuleAction
  note: string | null
}
export type RuleBody = Omit<Rule, 'id'>
export type RuleChangeBody = Pick<Rule, 'match' | 'action' | 'note'>

export interface PushSubscriptionBody {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

// ---- The client ------------------------------------------------------------

export class ApiError extends Error {
  readonly status: number
  readonly code: string | undefined

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'

async function call<T>(method: Method, path: string, body?: unknown): Promise<T> {
  // Every request that changes something carries a JSON body, even an empty
  // one: the server refuses a change that is not JSON, which is part of its
  // defence against cross-site requests. The browser adds the Origin header.
  const changes = method !== 'GET'
  const response = await fetch(path, {
    method,
    headers: changes ? { 'Content-Type': 'application/json' } : { Accept: 'application/json' },
    body: changes ? JSON.stringify(body ?? {}) : undefined,
    credentials: 'same-origin',
  })
  if (!response.ok) {
    const parsed = await response
      .json()
      .then((json: Partial<ApiErrorBody>) => json)
      .catch(() => ({}) as Partial<ApiErrorBody>)
    throw new ApiError(
      response.status,
      typeof parsed.error === 'string' ? parsed.error : `${response.status} ${response.statusText}`,
      typeof parsed.code === 'string' ? parsed.code : undefined,
    )
  }
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

/** An id goes into a path, so it must not be able to change the path. */
function seg(id: string): string {
  return encodeURIComponent(id)
}

export interface CallPage {
  calls: CallSummary[]
  nextBefore: string | null
}

export const api = {
  me: () => call<Me>('GET', '/api/me'),

  /**
   * The first step of a setup link: trades the link's token for a ticket
   * that works for 5 minutes, in this browser only (the server sets a
   * cookie with it). The token goes in the body of this one request and
   * nowhere else; the ticket is what the passkey registration carries.
   */
  startSetup: (token: string) => call<{ ticket: string }>('POST', '/api/auth/setup/start', { token }),

  openCalls: () => call<CallPage>('GET', '/api/calls?view=open'),
  history: (before: string | null) =>
    call<CallPage>(
      'GET',
      before === null ? '/api/calls?view=history' : `/api/calls?view=history&before=${encodeURIComponent(before)}`,
    ),
  call: (id: string) => call<CallDetail>('GET', `/api/calls/${seg(id)}`),
  approve: (id: string, bindingHash: string) =>
    call<CallDetail>('POST', `/api/calls/${seg(id)}/approve`, { bindingHash }),
  /** An empty reason is left out, so the agent is not told "" as a reason. */
  deny: (id: string, reason: string) =>
    call<CallDetail>('POST', `/api/calls/${seg(id)}/deny`, reason.trim() === '' ? {} : { reason }),
  /** "Don't allow" on Google's form: a denial that names the form. */
  denyConfirmation: (id: string, confirmationId: string) =>
    call<CallDetail>('POST', `/api/calls/${seg(id)}/deny`, { confirmationId }),
  /** The only answer to Google's form that this app can send. */
  allowOnce: (id: string, confirmationId: string) =>
    call<CallDetail>('POST', `/api/calls/${seg(id)}/confirm`, {
      confirmationId,
      choice: 'ALLOW_ONCE',
    }),

  agents: () => call<{ agents: Agent[] }>('GET', '/api/agents'),
  createAgent: (name: string) => call<CreatedAgent>('POST', '/api/agents', { name }),
  disableAgent: (id: string) => call<unknown>('POST', `/api/agents/${seg(id)}/disable`),
  enableAgent: (id: string) => call<unknown>('POST', `/api/agents/${seg(id)}/enable`),
  setGrants: (id: string, connectionIds: string[]) =>
    call<unknown>('PUT', `/api/agents/${seg(id)}/grants`, { connectionIds }),

  connections: () => call<{ connections: Connection[] }>('GET', '/api/connections'),
  createConnection: (kind: ConnectionKind, name: string) => call<unknown>('POST', '/api/connections', { kind, name }),
  /** The answer is the connection: the server never sends a key back. */
  setKey: (id: string, body: KeyBody) => call<unknown>('PUT', `/api/connections/${seg(id)}/key`, body),
  connect: (id: string) =>
    call<{ authorizationUrl: string }>('POST', `/api/connections/${seg(id)}/connect`),
  acknowledgeToolChanges: (id: string) =>
    call<unknown>('POST', `/api/connections/${seg(id)}/tool-changes/acknowledge`),
  refreshTools: (id: string) => call<unknown>('POST', `/api/connections/${seg(id)}/refresh-tools`),
  deleteConnection: (id: string) => call<unknown>('DELETE', `/api/connections/${seg(id)}`),
  finishOAuth: (query: string) => call<unknown>('POST', '/api/oauth/finish', { query }),

  rules: () => call<{ rules: Rule[] }>('GET', '/api/rules'),
  /** Without patterns, sets the rule of the combination. With patterns, adds a rule. */
  setRule: (rule: RuleBody) => call<unknown>('PUT', '/api/rules', rule),
  changeRule: (id: string, change: RuleChangeBody) => call<unknown>('PUT', `/api/rules/${seg(id)}`, change),
  deleteRule: (id: string) => call<unknown>('DELETE', `/api/rules/${seg(id)}`),

  subscribe: (subscription: PushSubscriptionBody) =>
    call<unknown>('POST', '/api/push/subscriptions', subscription),
  unsubscribe: (endpoint: string) => call<unknown>('DELETE', '/api/push/subscriptions', { endpoint }),
  pushTest: () => call<unknown>('POST', '/api/push/test'),
}

/** A message for an error, for the owner to read. */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}
