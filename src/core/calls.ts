// The call store: every call an agent makes, and its state machine.
//
// Every statement that sets `calls.status` is in this file (test/boundaries
// checks it). The states and transitions are in docs/design.md, "The call
// state machine". The rules this file keeps:
//
// - A transition is an UPDATE whose WHERE names the state it leaves and its
//   guard. If it changes no row, the transition did not happen, and the
//   caller gets a refusal. Nothing reads a row, decides in JavaScript, and
//   then writes without the guard.
// - Every time comparison is `clock_timestamp()` in SQL: the database's clock
//   at the moment the statement runs. Never the server's clock, and never
//   `now()`, which is the time the transaction began.
// - A guarded transition first locks the row (SELECT ... FOR UPDATE) and then
//   runs its UPDATE as a second statement. Why: when an UPDATE waits for a row
//   that another transaction only locked (and did not change), Postgres does
//   not evaluate the WHERE again after the wait, so a clock_timestamp() in it
//   would be the time before the wait. After the explicit lock, the UPDATE
//   starts after the wait and its clock is fresh.
// - Every statement filters by profile. A call of another profile looks
//   exactly like a call that does not exist.
// - Arguments, results and confirmation forms are sealed with the history
//   key, under associated data that names the call and the column.

import { randomUUID } from 'node:crypto'
import { type Client, type Queryable, REQUEST_STATEMENT_TIMEOUT_MS, queryWithin, tx } from '../db.ts'
import { type CatalogueTool, type ConnectionKind, catalogueKind, catalogueTool, requestOf } from './catalogue.ts'
import { bindingHash, cachedToolHash, canonicalJson, parseHexHash, sha256 } from './hash.ts'
import type { NormalisedRequest } from './request.ts'
import { loadRuleAction } from './rules.ts'
import { associatedData, open, seal } from './seal.ts'
import { strictParse } from './strict-json.ts'
import type { CallStatus, Confirmation, Deps, Outcome, RuleAction, ToolResult } from './types.ts'

/** At most this many open calls per agent. */
export const MAX_OPEN_CALLS = 5
/** At most this many bytes of arguments in an agent's open calls. */
export const MAX_OPEN_ARGUMENT_BYTES = 512 * 1024
/** How long a runner holds a claimed call. The run's own deadline (90 s) is inside it. */
export const LEASE_SECONDS = 120
/** The tool server may ask for a confirmation this many times, minus one: the third form ends the call as `unknown`. */
export const MAX_CONFIRMATION_ROUNDS = 3
/** How long a result is kept after the call finished. */
export const RESULT_KEEP_HOURS = 24
/** A call that stays `approved` this long without a claim is "approved, not sent". */
export const IDLE_APPROVAL_SECONDS = 10
/** The longest deny reason that is stored. */
export const MAX_DENY_REASON_CHARS = 500

/** A call as the store returns it. Times are the database's. */
export interface Call {
  id: string
  profile: string
  agentId: string
  /** Null after the connection was deleted. */
  connectionId: string | null
  /** Snapshots taken when the call was made. */
  agentName: string
  connectionName: string
  connectionUrl: string
  accountSub: string
  account: string | null
  /** The tool's name at the tool server, for example `send_message`. */
  tool: string
  toolHash: Buffer
  argsHash: Buffer
  argsBytes: number
  /** The owner's screen shows this (as hex) and the approval must name it. */
  bindingHash: Buffer
  /** What the rule said when the call was made. */
  ruleAction: RuleAction
  status: CallStatus
  decision: 'approve' | 'deny' | null
  decidedBy: 'owner' | 'rule' | null
  decidedAt: Date | null
  denyReason: string | null
  approvedHash: Buffer | null
  createdAt: Date
  expiresAt: Date
  waitingUntil: Date | null
  leaseUntil: Date | null
  dispatchedAt: Date | null
  /** How many forms the tool server has sent. */
  rounds: number
  /** The id that an answer to the current form must name. Set only while `needs_confirmation`. */
  confirmationId: string | null
  /** A short code for `failed` and `unknown`. Never arguments or results. */
  error: string | null
  /** The HTTP status that a request of an API connection got. Null for other calls and until it finished. */
  httpStatus: number | null
  finishedAt: Date | null
  resultExpiresAt: Date | null
  /** True while an agent's request is being held for this call. */
  agentWaiting: boolean
  /** True if the call is `approved` and was decided at least IDLE_APPROVAL_SECONDS ago: nobody is running it. */
  approvedIdle: boolean
  /** True if `expires_at` has passed (a sweep may not have run yet). */
  pastExpiry: boolean
  /** True if the call had a result that is no longer kept. */
  resultExpired: boolean
  /**
   * The sealed columns. Open them with openCallArguments, openCallResult and
   * openCallConfirmation. `result` is null once `result_expires_at` passed,
   * even if the job that clears it has not run.
   */
  sealed: { args: Buffer | null; result: Buffer | null; confirmation: Buffer | null }
}

interface CallRow {
  id: string
  profile: string
  agent_id: string
  connection_id: string | null
  agent_name: string
  connection_name: string
  connection_url: string
  account_sub: string
  account: string | null
  tool: string
  tool_hash: Buffer
  args_sealed: Buffer | null
  args_hash: Buffer
  args_bytes: number
  binding_hash: Buffer
  rule_action: RuleAction
  status: CallStatus
  decision: 'approve' | 'deny' | null
  decided_by: 'owner' | 'rule' | null
  decided_at: Date | null
  deny_reason: string | null
  approved_hash: Buffer | null
  created_at: Date
  expires_at: Date
  waiting_until: Date | null
  lease_until: Date | null
  dispatched_at: Date | null
  rounds: number
  confirmation_id: string | null
  confirmation_sealed: Buffer | null
  result_sealed: Buffer | null
  result_expires_at: Date | null
  error: string | null
  http_status: number | null
  finished_at: Date | null
  agent_waiting: boolean
  approved_idle: boolean
  past_expiry: boolean
  result_expired: boolean
}

// The columns of a Call. Used after SELECT and after RETURNING, so every read
// computes the clock-based flags the same way. `run_token` is not here: only
// the runner that claimed a call knows it.
const callColumns = (result: string): string => `
  id, profile, agent_id, connection_id, agent_name, connection_name, connection_url,
  account_sub, account, tool, tool_hash, args_sealed, args_hash, args_bytes, binding_hash,
  rule_action, status, decision, decided_by, decided_at, deny_reason, approved_hash,
  created_at, expires_at, waiting_until, lease_until, dispatched_at, rounds,
  confirmation_id, confirmation_sealed,
  ${result} AS result_sealed,
  result_expires_at, error, http_status, finished_at,
  COALESCE(waiting_until > clock_timestamp(), false) AS agent_waiting,
  (status = 'approved' AND COALESCE(decided_at, created_at) <= clock_timestamp() - make_interval(secs => ${IDLE_APPROVAL_SECONDS})) AS approved_idle,
  (expires_at <= clock_timestamp()) AS past_expiry,
  COALESCE(result_expires_at <= clock_timestamp(), false) AS result_expired`
const CALL_COLUMNS = callColumns('CASE WHEN result_expires_at > clock_timestamp() THEN result_sealed END')
/** For the lists, which show no result: a result can be 1 MiB, and a page has 50 calls. */
const LIST_COLUMNS = callColumns('NULL::bytea')

const OPEN_SQL = `('pending', 'approved', 'running', 'needs_confirmation')`
const FINAL_SQL = `('succeeded', 'failed', 'denied', 'expired', 'unknown')`

function toCall(row: CallRow): Call {
  return {
    id: row.id,
    profile: row.profile,
    agentId: row.agent_id,
    connectionId: row.connection_id,
    agentName: row.agent_name,
    connectionName: row.connection_name,
    connectionUrl: row.connection_url,
    accountSub: row.account_sub,
    account: row.account,
    tool: row.tool,
    toolHash: row.tool_hash,
    argsHash: row.args_hash,
    argsBytes: row.args_bytes,
    bindingHash: row.binding_hash,
    ruleAction: row.rule_action,
    status: row.status,
    decision: row.decision,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    denyReason: row.deny_reason,
    approvedHash: row.approved_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    waitingUntil: row.waiting_until,
    leaseUntil: row.lease_until,
    dispatchedAt: row.dispatched_at,
    rounds: row.rounds,
    confirmationId: row.confirmation_id,
    error: row.error,
    httpStatus: row.http_status,
    finishedAt: row.finished_at,
    resultExpiresAt: row.result_expires_at,
    agentWaiting: row.agent_waiting,
    approvedIdle: row.approved_idle,
    pastExpiry: row.past_expiry,
    resultExpired: row.result_expired,
    sealed: { args: row.args_sealed, result: row.result_sealed, confirmation: row.confirmation_sealed },
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * True if `text` is a uuid in Postgres's own lowercase form. Ids from agents
 * and from URLs are checked with this first, so a made-up id gives "no such
 * call" instead of a database error.
 */
export function isUuid(text: unknown): text is string {
  return typeof text === 'string' && UUID.test(text)
}

/**
 * Locks one call of the profile for the rest of the transaction, and returns
 * it. Null if there is none.
 *
 * Two statements. The first only takes the lock, and may wait for it. The
 * second reads the call after the wait, so its clock-based columns (is the
 * result still kept? has the call expired?) are of now, not of before the wait.
 */
async function lockCall(client: Client, profile: string, id: string): Promise<Call | null> {
  const locked = await client.query('SELECT 1 FROM calls WHERE id = $1 AND profile = $2 FOR UPDATE', [id, profile])
  if (locked.rowCount !== 1) return null
  const result = await client.query<CallRow>(`SELECT ${CALL_COLUMNS} FROM calls WHERE id = $1 AND profile = $2`, [id, profile])
  const row = result.rows[0]
  return row === undefined ? null : toCall(row)
}

// ---------------------------------------------------------------------------
// Creating a call

export interface NewCall {
  profile: string
  /** The agent whose key made the request. */
  agentId: string
  connectionId: string
  /** The tool's name at the tool server (not the `<connection>__<tool>` name). */
  tool: string
  /** The arguments as the agent sent them, already read by strictParse. They are checked against the catalogue again here. */
  arguments: unknown
  /**
   * The new call's id, made by the caller before the transaction. If the
   * commit's answer is lost (see commitWasAttempted in db.ts), the caller can
   * still name the call that may exist. Made here if left out.
   */
  id?: string
}

export type CreateRefusal =
  | 'no_such_agent'
  | 'agent_disabled'
  | 'no_such_connection'
  | 'not_granted'
  | 'not_connected'
  | 'no_such_tool'
  | 'invalid_arguments'
  | 'too_many_open_calls'
  | 'too_many_argument_bytes'

export type CreateCallResult =
  /** `call.status` says what the rule decided: `pending` (ask), `approved` (allow) or `denied` (deny). */
  | { ok: true; call: Call }
  /** No row was made. `detail` (for `invalid_arguments`) names fields, never values. */
  | { ok: false; reason: CreateRefusal; detail?: string }

/** `request` is set for a call of the `request` tool: the rules with patterns are for it. */
type CheckedArguments = { ok: true; text: string; request: NormalisedRequest | undefined } | { ok: false; detail: string }

/** The arguments checked against the tool's schema, as the canonical JSON that is stored and hashed. */
function checkArguments(tool: CatalogueTool, args: unknown): CheckedArguments {
  const parsed = tool.parse(args)
  if (!parsed.ok) return { ok: false, detail: parsed.error }
  try {
    return { ok: true, text: canonicalJson(parsed.value), request: requestOf(tool, parsed.value) }
  } catch {
    // For example a string with a lone surrogate.
    return { ok: false, detail: 'arguments: not representable as JSON' }
  }
}

/**
 * Makes a call, in one transaction. The arguments are checked against the
 * catalogue first, without locks. Then it resolves the rule (ask → `pending`,
 * allow → `approved` decided by rule, deny → `denied` decided by rule with no
 * arguments stored), checks the agent, grant, connection, tool and arguments,
 * and for ask and allow enforces the limits with the agent's row locked: at
 * most MAX_OPEN_CALLS open calls and MAX_OPEN_ARGUMENT_BYTES of arguments in
 * them, where a call past its `expires_at` does not count. The arguments are
 * stored as their canonical JSON, sealed with the history key, and the
 * snapshots and hashes that the claim checks later are taken here.
 *
 * After an `approved` call, the caller runs it (`Executor.run`).
 */
export async function createCall(deps: Deps, input: NewCall): Promise<CreateCallResult> {
  if (!isUuid(input.agentId)) return { ok: false, reason: 'no_such_agent' }
  if (!isUuid(input.connectionId)) return { ok: false, reason: 'no_such_connection' }
  if (input.id !== undefined && !isUuid(input.id)) throw new Error('createCall: id must be a lowercase uuid')
  const id = input.id ?? randomUUID()

  // The arguments are checked before the transaction takes its locks, so the
  // check's CPU time never holds the profile's and the agent's rows. It needs
  // only the connection's kind, read here without a lock; the transaction
  // reads the connection again and checks that the kind is the same. (If the
  // connection is not found here, the transaction finds out why.)
  const kindRow = await queryWithin<{ kind: string }>(deps.pool, REQUEST_STATEMENT_TIMEOUT_MS, 'SELECT kind FROM connections WHERE id = $1 AND profile = $2', [
    input.connectionId,
    input.profile,
  ])
  const checkedKind = kindRow.rows[0]?.kind
  let checked: CheckedArguments | null = null
  if (checkedKind !== undefined) {
    const kind = catalogueKind(checkedKind, deps.config)
    const tool = kind === null ? null : catalogueTool(kind, input.tool)
    if (tool !== null) {
      checked = checkArguments(tool, input.arguments)
      if (!checked.ok) return { ok: false, reason: 'invalid_arguments', detail: checked.detail }
    }
  }

  return tx(deps.pool, async (client) => {
    // The profile's lock (shared): no change to agents, grants, rules or
    // connections commits while this transaction reads them, so the rule and
    // the snapshots belong together.
    const profile = await client.query('SELECT 1 FROM profiles WHERE name = $1 FOR SHARE', [input.profile])
    if (profile.rowCount !== 1) return { ok: false, reason: 'no_such_agent' }

    // The agent's lock (exclusive): two creations for one agent take turns,
    // so they cannot both pass the limits.
    const agentResult = await client.query<{ name: string; disabled: boolean }>(
      'SELECT name, disabled FROM agents WHERE id = $1 AND profile = $2 FOR UPDATE',
      [input.agentId, input.profile],
    )
    const agent = agentResult.rows[0]
    if (agent === undefined) return { ok: false, reason: 'no_such_agent' }
    if (agent.disabled) return { ok: false, reason: 'agent_disabled' }

    const connectionResult = await client.query<{
      name: string
      kind: string
      url: string
      status: string
      account_sub: string | null
      account: string | null
      tools: unknown
    }>('SELECT name, kind, url, status, account_sub, account, tools FROM connections WHERE id = $1 AND profile = $2', [
      input.connectionId,
      input.profile,
    ])
    const connection = connectionResult.rows[0]
    if (connection === undefined) return { ok: false, reason: 'no_such_connection' }

    const granted = await client.query('SELECT 1 FROM grants WHERE profile = $1 AND agent_id = $2 AND connection_id = $3', [
      input.profile,
      input.agentId,
      input.connectionId,
    ])
    if (granted.rowCount !== 1) return { ok: false, reason: 'not_granted' }
    if (connection.status !== 'connected' || connection.account_sub === null) return { ok: false, reason: 'not_connected' }

    const kind = catalogueKind(connection.kind, deps.config)
    const tool = kind === null ? null : catalogueTool(kind, input.tool)
    const toolHash = cachedToolHash(connection.tools, input.tool)
    if (tool === null || toolHash === null) return { ok: false, reason: 'no_such_tool' }

    // Checked above for this kind. Only if the connection appeared or changed
    // its kind in between are they checked here, under the locks.
    const args = checked !== null && checkedKind === connection.kind ? checked : checkArguments(tool, input.arguments)
    if (!args.ok) return { ok: false, reason: 'invalid_arguments', detail: args.detail }
    const argsText = args.text
    const argsHash = sha256(argsText)
    const argsBytes = Buffer.byteLength(argsText, 'utf8')

    const action = await loadRuleAction(client, input.profile, {
      agentId: input.agentId,
      connectionId: input.connectionId,
      tool: input.tool,
      request: args.request,
    })

    if (action !== 'deny') {
      // Open calls that have not passed expires_at, even if no sweep has
      // moved the others to `expired` yet. The same rule for all four open
      // states: a `running` call is past expires_at for two minutes at most.
      const usage = await client.query<{ calls: number; bytes: string }>(
        `SELECT count(*)::int AS calls, COALESCE(sum(args_bytes), 0)::bigint AS bytes FROM calls
          WHERE profile = $1 AND agent_id = $2
            AND status IN ${OPEN_SQL} AND expires_at > clock_timestamp()`,
        [input.profile, input.agentId],
      )
      const { calls, bytes } = usage.rows[0] as { calls: number; bytes: string }
      if (calls >= MAX_OPEN_CALLS) return { ok: false, reason: 'too_many_open_calls' }
      if (Number(bytes) + argsBytes > MAX_OPEN_ARGUMENT_BYTES) return { ok: false, reason: 'too_many_argument_bytes' }
    }

    const binding = bindingHash({
      profile: input.profile,
      connectionId: input.connectionId,
      connectionUrl: connection.url,
      accountSub: connection.account_sub,
      tool: input.tool,
      toolHash,
      argsHash,
    })
    const status: CallStatus = action === 'ask' ? 'pending' : action === 'allow' ? 'approved' : 'denied'
    // A call that a rule denied keeps no arguments: only their hash and size.
    const argsSealed = action === 'deny' ? null : seal(deps.config.historyKey, argsText, associatedData.call(id, 'args'))

    const inserted = await client.query<CallRow>(
      `INSERT INTO calls (
         id, profile, agent_id, connection_id, agent_name, connection_name, connection_url,
         account_sub, account, tool, tool_hash, args_sealed, args_hash, args_bytes, binding_hash,
         rule_action, status, decision, decided_by, decided_at, expires_at, finished_at)
       VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text,
         CASE $17::text WHEN 'approved' THEN 'approve' WHEN 'denied' THEN 'deny' END,
         CASE WHEN $17::text = 'pending' THEN NULL ELSE 'rule' END,
         CASE WHEN $17::text = 'pending' THEN NULL ELSE clock_timestamp() END,
         CASE WHEN $17::text = 'denied' THEN clock_timestamp() ELSE clock_timestamp() + make_interval(secs => $18) END,
         CASE WHEN $17::text = 'denied' THEN clock_timestamp() END)
       RETURNING ${CALL_COLUMNS}`,
      [
        id,
        input.profile,
        input.agentId,
        input.connectionId,
        agent.name,
        connection.name,
        connection.url,
        connection.account_sub,
        connection.account,
        input.tool,
        toolHash,
        argsSealed,
        argsHash,
        argsBytes,
        binding,
        action,
        status,
        deps.config.callLifetimeSeconds,
      ],
    )
    return { ok: true, call: toCall(inserted.rows[0] as CallRow) }
    // Only the agents' endpoint creates calls: each statement is limited, so
    // a blocked one cannot keep the request open long after its hold.
  }, { statementTimeoutMs: REQUEST_STATEMENT_TIMEOUT_MS })
}

// ---------------------------------------------------------------------------
// Reads. Each brings calls past their time to their final state first: the
// owner's reads with sweep(), the agents' endpoint with settleCall() for its one call.

/** One call of the profile, or null. */
export async function getCall(deps: Deps, profile: string, id: string): Promise<Call | null> {
  if (!isUuid(id)) return null
  await sweep(deps.pool, profile)
  const result = await deps.pool.query<CallRow>(`SELECT ${CALL_COLUMNS} FROM calls WHERE id = $1 AND profile = $2`, [id, profile])
  const row = result.rows[0]
  return row === undefined ? null : toCall(row)
}

/** True if the call's time has passed, so that settleCall (or the sweep) would move it to its final state. */
const DUE_SQL = `(
  (status IN ('pending', 'approved', 'needs_confirmation') AND expires_at <= clock_timestamp())
  OR (status = 'running' AND (lease_until IS NULL OR lease_until <= clock_timestamp()))) AS due`

/**
 * One call of the profile that this agent made, or null. For the agents'
 * endpoint (`check_call` and the hold): another agent's call, another
 * profile's call and a made-up id all give null.
 *
 * It never runs the profile-wide sweep: reading one agent's receipt must not
 * change other agents' calls or wait for their locks. It reads the call
 * first, by profile, agent and id; only if that call's time has passed does
 * it lock it and bring it to its final state (settleCall). In the common case
 * that is one statement, so a hold can poll with it.
 *
 * "Not found" must be certain, because it tells the agent that it may send
 * the call again. A creation of this agent's that is still committing (its
 * commit's answer may have been lost) holds the agent's row `FOR UPDATE`
 * until its commit is complete and visible. So before it answers "not found",
 * it waits for that lock (KEY SHARE does not conflict with the budget's update
 * of the row) and reads again: the second read sees any call that committed.
 */
export async function getAgentCall(deps: Deps, profile: string, agentId: string, id: string): Promise<Call | null> {
  if (!isUuid(id) || !isUuid(agentId)) return null
  const select = `SELECT ${CALL_COLUMNS}, ${DUE_SQL} FROM calls WHERE id = $1 AND profile = $2 AND agent_id = $3`
  const params = [id, profile, agentId]
  // A plain SELECT never waits for a row lock, so a limit kept by this
  // process is enough; the statements below can wait, so Postgres keeps theirs.
  const first = await queryWithin<CallRow & { due: boolean }>(deps.pool, REQUEST_STATEMENT_TIMEOUT_MS, select, params)
  const row = first.rows[0]
  if (row !== undefined && !row.due) return toCall(row)

  return tx(deps.pool, async (client) => {
    if (row === undefined) {
      await client.query('SELECT 1 FROM agents WHERE id = $1 AND profile = $2 FOR KEY SHARE', [agentId, profile])
    }
    const locked = await client.query('SELECT 1 FROM calls WHERE id = $1 AND profile = $2 AND agent_id = $3 FOR UPDATE', params)
    if (locked.rowCount !== 1) return null
    await settleCall(client, profile, id)
    const settled = await client.query<CallRow>(`SELECT ${CALL_COLUMNS} FROM calls WHERE id = $1 AND profile = $2`, [id, profile])
    return toCall(settled.rows[0] as CallRow)
  }, { statementTimeoutMs: REQUEST_STATEMENT_TIMEOUT_MS })
}

/** getAgentCall, by the name the hold's loop uses. Each poll is one statement unless the call's time has passed. */
export async function pollAgentCall(deps: Deps, profile: string, agentId: string, id: string): Promise<Call | null> {
  return getAgentCall(deps, profile, agentId, id)
}

/** The profile's open calls (`pending`, `approved`, `running`, `needs_confirmation`), oldest first. */
export async function listOpenCalls(deps: Deps, profile: string): Promise<Call[]> {
  await sweep(deps.pool, profile)
  const result = await deps.pool.query<CallRow>(
    `SELECT ${LIST_COLUMNS} FROM calls WHERE profile = $1 AND status IN ${OPEN_SQL} ORDER BY created_at, id LIMIT 500`,
    [profile],
  )
  return result.rows.map(toCall)
}

/**
 * The profile's finished calls, newest first, a page at a time. `before` is
 * the `nextBefore` of the previous page (a call id); an id that is not a call
 * of this profile gives an empty page. `limit` is 1 to 100, default 50.
 */
export async function listHistory(
  deps: Deps,
  profile: string,
  options: { before?: string | null; limit?: number } = {},
): Promise<{ calls: Call[]; nextBefore: string | null }> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100)
  const before = options.before ?? null
  if (before !== null && !isUuid(before)) return { calls: [], nextBefore: null }
  await sweep(deps.pool, profile)
  // The cursor is (created_at, id) of the last call shown, looked up in the
  // same profile. The id breaks ties between calls made in the same microsecond.
  const result = await deps.pool.query<CallRow>(
    `SELECT ${LIST_COLUMNS} FROM calls
      WHERE profile = $1 AND status IN ${FINAL_SQL}
        AND ($2::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM calls WHERE id = $2 AND profile = $1))
      ORDER BY created_at DESC, id DESC
      LIMIT $3`,
    [profile, before, limit + 1],
  )
  const calls = result.rows.slice(0, limit).map(toCall)
  const nextBefore = result.rows.length > limit ? (calls[calls.length - 1] as Call).id : null
  return { calls, nextBefore }
}

/** The exact arguments, or null if they are not kept (a rule denied the call, or they were pruned). Throws SealError if they do not open. */
export function openCallArguments(historyKey: Buffer, call: Call): Record<string, unknown> | null {
  if (call.sealed.args === null) return null
  return JSON.parse(open(historyKey, call.sealed.args, associatedData.call(call.id, 'args')).toString('utf8')) as Record<string, unknown>
}

/** The tool result, or null if there is none or it is no longer kept (see `resultExpired`). Throws SealError if it does not open. */
export function openCallResult(historyKey: Buffer, call: Call): ToolResult | null {
  if (call.sealed.result === null) return null
  return JSON.parse(open(historyKey, call.sealed.result, associatedData.call(call.id, 'result')).toString('utf8')) as ToolResult
}

/**
 * The tool server's latest confirmation form, or null. It stays stored after
 * the owner answered (the retry needs it); show it as a form to answer only
 * while the call is `needs_confirmation`. Throws SealError if it does not open.
 */
export function openCallConfirmation(historyKey: Buffer, call: Call): Confirmation | null {
  if (call.sealed.confirmation === null) return null
  return JSON.parse(
    open(historyKey, call.sealed.confirmation, associatedData.call(call.id, 'confirmation')).toString('utf8'),
  ) as Confirmation
}

/**
 * Records that an agent's request is held for the call until `seconds` from
 * now, by the database clock. 0 says that no agent is waiting any more.
 */
export async function setWaitingUntil(deps: Deps, profile: string, id: string, seconds: number): Promise<void> {
  if (!isUuid(id)) return
  // In a transaction only for its limits: the UPDATE can wait for the row's
  // lock, and a hold must not stay open for that long after its deadline.
  await tx(
    deps.pool,
    async (client) => {
      await client.query('UPDATE calls SET waiting_until = clock_timestamp() + make_interval(secs => $3) WHERE id = $1 AND profile = $2', [
        id,
        profile,
        Math.max(0, seconds),
      ])
    },
    { statementTimeoutMs: REQUEST_STATEMENT_TIMEOUT_MS },
  )
}

/**
 * Records that an agent's request is held for the call until `seconds` from
 * now, by the database clock, and returns that time (null if there is no such
 * call). Two requests can hold one call (a tool call and a check_call), so a
 * later time that is already stored is kept. The time is cut to whole
 * milliseconds, so that the Date returned is exactly the stored value and
 * stopWaiting can compare with it.
 */
export async function startWaiting(deps: Deps, profile: string, id: string, seconds: number): Promise<Date | null> {
  if (!isUuid(id)) return null
  return tx(
    deps.pool,
    async (client) => {
      const result = await client.query<{ until: Date }>(
        `WITH mine AS (SELECT date_trunc('milliseconds', clock_timestamp() + make_interval(secs => $3)) AS until)
         UPDATE calls SET waiting_until = GREATEST(calls.waiting_until, mine.until)
           FROM mine
          WHERE calls.id = $1 AND calls.profile = $2
          RETURNING mine.until`,
        [id, profile, Math.max(0, seconds)],
      )
      return result.rows[0]?.until ?? null
    },
    // Only for its limits: the UPDATE can wait for the row's lock.
    { statementTimeoutMs: REQUEST_STATEMENT_TIMEOUT_MS },
  )
}

/**
 * Ends the hold that startWaiting returned `until` for: clears `waiting_until`
 * only if it is still this hold's time. Any other stored time belongs to
 * another request that still holds the call, and stays, so the owner's card
 * still says that an agent is waiting.
 *
 * One column cannot remember every hold. When the hold whose time is stored
 * ends first while another, with an earlier time, still holds the call, this
 * clears it; the other hold puts its own time back at its next poll (see
 * src/submit/hold.ts), so the card is wrong for at most one poll (2 s).
 */
export async function stopWaiting(deps: Deps, profile: string, id: string, until: Date): Promise<void> {
  if (!isUuid(id)) return
  await tx(
    deps.pool,
    async (client) => {
      await client.query('UPDATE calls SET waiting_until = NULL WHERE id = $1 AND profile = $2 AND waiting_until = $3', [id, profile, until])
    },
    { statementTimeoutMs: REQUEST_STATEMENT_TIMEOUT_MS },
  )
}

// ---------------------------------------------------------------------------
// The owner's transitions

export type TransitionRefusal =
  /** No such call in this profile. */
  | 'not_found'
  /** The call is not in a state that allows it (already decided, running, finished). */
  | 'wrong_status'
  /** The call's `expires_at` has passed. */
  | 'expired'
  /** The binding hash is not the call's: the screen showed something else. */
  | 'binding_mismatch'
  /** The confirmation id is not the current form's. */
  | 'confirmation_mismatch'

export type TransitionResult =
  | { ok: true; call: Call }
  /** `call` is the call as it is now (null for `not_found`), so the caller can show it again. */
  | { ok: false; reason: TransitionRefusal; call: Call | null }

/**
 * The owner approves a `pending` call. `bindingHashHex` is the binding hash
 * that the owner's screen showed; it must equal the call's, and is stored as
 * `approved_hash`. Fails after `expires_at` by the database clock, also when
 * the approval had to wait for a lock. After it, the caller runs the call.
 */
export async function approveCall(deps: Deps, profile: string, id: string, bindingHashHex: string): Promise<TransitionResult> {
  if (!isUuid(id)) return { ok: false, reason: 'not_found', call: null }
  const hash = parseHexHash(bindingHashHex)
  return tx(deps.pool, async (client) => {
    const current = await lockCall(client, profile, id)
    if (current === null) return { ok: false, reason: 'not_found', call: null }
    if (hash === null) return { ok: false, reason: 'binding_mismatch', call: current }
    const updated = await client.query<CallRow>(
      `UPDATE calls
          SET status = 'approved', decision = 'approve', decided_by = 'owner', decided_at = clock_timestamp(), approved_hash = $3
        WHERE id = $1 AND profile = $2 AND status = 'pending' AND expires_at > clock_timestamp() AND binding_hash = $3
        RETURNING ${CALL_COLUMNS}`,
      [id, profile, hash],
    )
    if (updated.rowCount === 1) return { ok: true, call: toCall(updated.rows[0] as CallRow) }
    // Which guard failed. Only to choose the answer: the UPDATE above decided.
    if (current.status !== 'pending') return { ok: false, reason: 'wrong_status', call: current }
    if (!current.bindingHash.equals(hash)) return { ok: false, reason: 'binding_mismatch', call: current }
    return { ok: false, reason: 'expired', call: current }
  })
}

/**
 * The owner denies a call that is `pending`, or `needs_confirmation` (then
 * `confirmationId` must be the current form's; the tool server is not told,
 * and its challenge lapses). Fails after `expires_at`: such a call expires.
 */
export async function denyCall(
  deps: Deps,
  profile: string,
  id: string,
  options: { reason?: string | null; confirmationId?: string | null } = {},
): Promise<TransitionResult> {
  if (!isUuid(id)) return { ok: false, reason: 'not_found', call: null }
  const given = options.reason ?? ''
  const reason = given === '' ? null : given.slice(0, MAX_DENY_REASON_CHARS)
  // A malformed id can match no form; a null one only `pending`.
  const confirmationId = isUuid(options.confirmationId) ? options.confirmationId : null
  return tx(deps.pool, async (client) => {
    const current = await lockCall(client, profile, id)
    if (current === null) return { ok: false, reason: 'not_found', call: null }
    const updated = await client.query<CallRow>(
      `UPDATE calls
          SET status = 'denied', decision = 'deny', decided_by = 'owner', decided_at = clock_timestamp(),
              deny_reason = $3, confirmation_id = NULL, finished_at = clock_timestamp()
        WHERE id = $1 AND profile = $2 AND expires_at > clock_timestamp()
          AND (status = 'pending' OR (status = 'needs_confirmation' AND confirmation_id = $4::uuid))
        RETURNING ${CALL_COLUMNS}`,
      [id, profile, reason, confirmationId],
    )
    if (updated.rowCount === 1) return { ok: true, call: toCall(updated.rows[0] as CallRow) }
    if (current.status !== 'pending' && current.status !== 'needs_confirmation') return { ok: false, reason: 'wrong_status', call: current }
    if (current.status === 'needs_confirmation' && (confirmationId === null || current.confirmationId !== confirmationId)) {
      return { ok: false, reason: 'confirmation_mismatch', call: current }
    }
    return { ok: false, reason: 'expired', call: current }
  })
}

/**
 * The owner answers the tool server's form with its only allowed choice,
 * `ALLOW_ONCE`. `confirmationId` must be the current form's; it is cleared,
 * so one answer is used once and cannot confirm a later form. The call goes
 * back to `approved`; the caller then runs it, and the claim hands the runner
 * the stored form with the answer.
 */
export async function confirmCall(
  deps: Deps,
  profile: string,
  id: string,
  confirmationId: string,
  choice: 'ALLOW_ONCE',
): Promise<TransitionResult> {
  if (!isUuid(id)) return { ok: false, reason: 'not_found', call: null }
  return tx(deps.pool, async (client) => {
    const current = await lockCall(client, profile, id)
    if (current === null) return { ok: false, reason: 'not_found', call: null }
    // The type allows only ALLOW_ONCE; this guards callers that cast.
    if (choice !== 'ALLOW_ONCE' || !isUuid(confirmationId)) return { ok: false, reason: 'confirmation_mismatch', call: current }
    const updated = await client.query<CallRow>(
      // decided_at moves to now: it is the time of the owner's latest
      // decision, and "approved, not sent" is measured from it.
      `UPDATE calls SET status = 'approved', confirmation_id = NULL, decided_at = clock_timestamp()
        WHERE id = $1 AND profile = $2 AND status = 'needs_confirmation'
          AND confirmation_id = $3 AND expires_at > clock_timestamp()
        RETURNING ${CALL_COLUMNS}`,
      [id, profile, confirmationId],
    )
    if (updated.rowCount === 1) return { ok: true, call: toCall(updated.rows[0] as CallRow) }
    if (current.status !== 'needs_confirmation') return { ok: false, reason: 'wrong_status', call: current }
    if (current.confirmationId !== confirmationId) return { ok: false, reason: 'confirmation_mismatch', call: current }
    return { ok: false, reason: 'expired', call: current }
  })
}

// ---------------------------------------------------------------------------
// The runner's transitions: the claim, the dispatch mark, the finish

/** Which recheck at the claim failed. Stored on the call as `error = recheck:<code>`. */
export type RecheckCode =
  /** The agent is gone or disabled. */
  | 'agent'
  /** The agent no longer has a grant to the connection. */
  | 'grant'
  /** The rule now resolves to another action than at submit. */
  | 'rule'
  /** The connection was deleted. */
  | 'connection'
  /** The connection is not `connected`. */
  | 'connection_status'
  /** The connection's url is not the one the call was made for. */
  | 'connection_url'
  /** The connection's account is not the one the call was made for. */
  | 'account'
  /** The tool is not in the catalogue or not in the connection's tool list. */
  | 'tool'
  /** The tool server's definition of the tool changed since the call was made. */
  | 'tool_hash'
  /** The stored arguments do not open, do not pass the schema, or do not hash to `args_hash`. */
  | 'arguments'
  /** The binding hash from current data is not the call's, or not the one the owner approved. */
  | 'binding'
  /** The stored form of a confirmed call is missing or does not open. */
  | 'confirmation'

/** What a runner needs to send a claimed call, once. */
export interface ClaimedRun {
  callId: string
  profile: string
  /** Names this run in markDispatched and finishCall. */
  runToken: string
  leaseUntil: Date
  connectionId: string
  connectionKind: ConnectionKind
  connectionUrl: string
  /** The token used for the request must be of this generation. */
  generation: number
  /** The tool's name at the tool server. */
  tool: string
  /** The arguments to send, exactly as approved. */
  arguments: Record<string, unknown>
  /** Set when this run is the retry after the owner answered the tool server's form. */
  confirmation: { form: Confirmation; answer: 'ALLOW_ONCE' } | null
}

export type ClaimResult =
  | { kind: 'claimed'; run: ClaimedRun }
  /** A recheck failed: the call is now `failed` with `error = recheck:<code>`. Nothing may be sent. */
  | { kind: 'failed'; error: `recheck:${RecheckCode}` }
  /** The call was not `approved` (another runner has it, it is not approved yet, it finished, it expired), or it does not exist (status null). */
  | { kind: 'not_approved'; status: CallStatus | null }

/**
 * Claims an `approved` call for one runner, in one transaction. It locks the
 * profile's row (shared) and then the call's row, so a change to agents,
 * grants, rules or connections either commits before the checks read or
 * waits until this transaction ends. Then it checks, against current data:
 * not expired; the agent exists and is enabled; the grant exists; the rule
 * resolves as at submit; the connection exists, is `connected`, and has the
 * call's url and account; the tool is in the catalogue and its cached hash is
 * the call's; the arguments open, pass the schema and hash to `args_hash`;
 * the binding hash from current data is the call's and, for an owner's
 * approval, the approved one. Then the call is `running` with a fresh run
 * token and a lease of LEASE_SECONDS; or `failed` with `recheck:<code>`.
 *
 * The executor refreshes the cached tool list before it claims.
 */
export async function claimCall(deps: Deps, profile: string, id: string): Promise<ClaimResult> {
  if (!isUuid(id)) return { kind: 'not_approved', status: null }
  const result = await tx(deps.pool, async (client): Promise<ClaimResult> => {
    const profileRow = await client.query('SELECT 1 FROM profiles WHERE name = $1 FOR SHARE', [profile])
    if (profileRow.rowCount !== 1) return { kind: 'not_approved', status: null }
    const call = await lockCall(client, profile, id)
    if (call === null) return { kind: 'not_approved', status: null }
    if (call.status !== 'approved') return { kind: 'not_approved', status: call.status }
    if (call.pastExpiry) {
      // The sweep's transition, for this one call.
      const expired = await expireCall(client, profile, id)
      return { kind: 'not_approved', status: expired ? 'expired' : call.status }
    }

    const checked = await recheck(deps, client, call)
    if (!checked.ok) {
      const error = `recheck:${checked.code}` as const
      const failed = await client.query(
        `UPDATE calls SET status = 'failed', error = $3, finished_at = clock_timestamp()
          WHERE id = $1 AND profile = $2 AND status = 'approved'`,
        [id, profile, error],
      )
      if (failed.rowCount !== 1) throw new Error('the claimed call changed under its lock')
      return { kind: 'failed', error }
    }

    const runToken = randomUUID()
    const claimed = await client.query<{ lease_until: Date }>(
      `UPDATE calls
          SET status = 'running', run_token = $3, lease_until = clock_timestamp() + make_interval(secs => $4), dispatched_at = NULL
        WHERE id = $1 AND profile = $2 AND status = 'approved' AND expires_at > clock_timestamp()
        RETURNING lease_until`,
      [id, profile, runToken, LEASE_SECONDS],
    )
    const row = claimed.rows[0]
    if (row === undefined) {
      // The rechecks took us past expires_at.
      const expired = await expireCall(client, profile, id)
      return { kind: 'not_approved', status: expired ? 'expired' : call.status }
    }
    return { kind: 'claimed', run: { ...checked.run, runToken, leaseUntil: row.lease_until } }
  })
  if (result.kind === 'failed') deps.log.warn('call_recheck_failed', { profile, call: id, error: result.error })
  return result
}

/**
 * The rechecks of the claim. The rule comes after the arguments, because a
 * rule with patterns is resolved with the stored request. Runs inside the claim's
 * transaction, with its locks held.
 */
async function recheck(
  deps: Deps,
  client: Client,
  call: Call,
): Promise<{ ok: true; run: Omit<ClaimedRun, 'runToken' | 'leaseUntil'> } | { ok: false; code: RecheckCode }> {
  const agent = await client.query<{ disabled: boolean }>('SELECT disabled FROM agents WHERE id = $1 AND profile = $2', [
    call.agentId,
    call.profile,
  ])
  if (agent.rows[0] === undefined || agent.rows[0].disabled) return { ok: false, code: 'agent' }

  if (call.connectionId === null) return { ok: false, code: 'connection' }
  const connectionId = call.connectionId

  const granted = await client.query('SELECT 1 FROM grants WHERE profile = $1 AND agent_id = $2 AND connection_id = $3', [
    call.profile,
    call.agentId,
    connectionId,
  ])
  if (granted.rowCount !== 1) return { ok: false, code: 'grant' }

  const connectionResult = await client.query<{
    kind: string
    url: string
    status: string
    account_sub: string | null
    generation: number
    tools: unknown
  }>('SELECT kind, url, status, account_sub, generation, tools FROM connections WHERE id = $1 AND profile = $2', [
    connectionId,
    call.profile,
  ])
  const connection = connectionResult.rows[0]
  if (connection === undefined) return { ok: false, code: 'connection' }
  if (connection.status !== 'connected') return { ok: false, code: 'connection_status' }
  if (connection.url !== call.connectionUrl) return { ok: false, code: 'connection_url' }
  if (connection.account_sub === null || connection.account_sub !== call.accountSub) return { ok: false, code: 'account' }

  const kind = catalogueKind(connection.kind, deps.config)
  const tool = kind === null ? null : catalogueTool(kind, call.tool)
  const toolHash = cachedToolHash(connection.tools, call.tool)
  if (kind === null || tool === null || toolHash === null) return { ok: false, code: 'tool' }
  if (!toolHash.equals(call.toolHash)) return { ok: false, code: 'tool_hash' }

  // The arguments: open, read, check against the schema, hash.
  let args: Record<string, unknown>
  try {
    const text = openCallArgumentsText(deps.config.historyKey, call)
    if (text === null) return { ok: false, code: 'arguments' }
    const read = strictParse(text)
    if (!read.ok) return { ok: false, code: 'arguments' }
    const parsed = tool.parse(read.value)
    if (!parsed.ok) return { ok: false, code: 'arguments' }
    if (!sha256(canonicalJson(parsed.value)).equals(call.argsHash)) return { ok: false, code: 'arguments' }
    args = parsed.value
  } catch {
    return { ok: false, code: 'arguments' }
  }

  const action = await loadRuleAction(client, call.profile, {
    agentId: call.agentId,
    connectionId,
    tool: call.tool,
    request: requestOf(tool, args),
  })
  if (action !== call.ruleAction) return { ok: false, code: 'rule' }

  const binding = bindingHash({
    profile: call.profile,
    connectionId,
    connectionUrl: connection.url,
    accountSub: connection.account_sub,
    tool: call.tool,
    toolHash,
    argsHash: call.argsHash,
  })
  if (!binding.equals(call.bindingHash)) return { ok: false, code: 'binding' }
  // An approved call was approved by the owner (who named a binding hash) or
  // by an allow rule. Anything else is not an approval we can trust.
  if (call.decidedBy === 'owner') {
    if (call.approvedHash === null || !binding.equals(call.approvedHash)) return { ok: false, code: 'binding' }
  } else if (call.decidedBy !== 'rule' || call.ruleAction !== 'allow') {
    return { ok: false, code: 'binding' }
  }

  // An `approved` call with a stored form is one the owner confirmed: only
  // confirmCall moves `needs_confirmation` back to `approved`.
  let confirmation: ClaimedRun['confirmation'] = null
  // `rounds` counts the forms independently of the stored form. A call that
  // has had a form and lost it must not go out as if it were a first request.
  if (call.rounds > 0 && call.sealed.confirmation === null) return { ok: false, code: 'confirmation' }
  if (call.rounds === 0 && call.sealed.confirmation !== null) return { ok: false, code: 'confirmation' }
  if (call.sealed.confirmation !== null) {
    try {
      const form = openCallConfirmation(deps.config.historyKey, call)
      if (form === null) return { ok: false, code: 'confirmation' }
      confirmation = { form, answer: 'ALLOW_ONCE' }
    } catch {
      // A form that does not open cannot be answered; nothing is sent.
      return { ok: false, code: 'confirmation' }
    }
  }

  return {
    ok: true,
    run: {
      callId: call.id,
      profile: call.profile,
      connectionId,
      connectionKind: kind.kind,
      connectionUrl: connection.url,
      generation: connection.generation,
      tool: call.tool,
      arguments: args,
      confirmation,
    },
  }
}

function openCallArgumentsText(historyKey: Buffer, call: Call): string | null {
  if (call.sealed.args === null) return null
  return open(historyKey, call.sealed.args, associatedData.call(call.id, 'args')).toString('utf8')
}

/** One call's move to `expired`, if its time has passed. Inside a transaction that holds its lock. */
async function expireCall(client: Client, profile: string, id: string): Promise<boolean> {
  const result = await client.query(
    `UPDATE calls SET status = 'expired', confirmation_id = NULL, finished_at = clock_timestamp()
      WHERE id = $1 AND profile = $2 AND status IN ('pending', 'approved', 'needs_confirmation') AND expires_at <= clock_timestamp()`,
    [id, profile],
  )
  return result.rowCount === 1
}

/** What a run is about to send with, for the dispatch mark to check against current data. */
export interface DispatchExpectation {
  connectionId: string
  /** The generation the claim read: the run's token belongs to it. */
  generation: number
  /** The tool hash the run checked (the call's `tool_hash`). */
  toolHash: Buffer
}

/**
 * The dispatch mark: done immediately before each request to the tool
 * server. True if the run still holds the call (`run_token` matches and the
 * lease has not passed); then `dispatched_at` is set. If false, send nothing.
 *
 * With `expected`, the mark is also the cut-off for the connection: in the
 * same transaction, the connection must still exist in the profile, be
 * `connected`, have that generation, and cache that hash for the call's tool.
 * A sign-in (new generation), a delete (no row) or a changed tool definition
 * that committed before the mark is seen by it, and nothing is marked.
 */
export async function markDispatched(
  deps: Deps,
  profile: string,
  id: string,
  runToken: string,
  expected?: DispatchExpectation,
): Promise<boolean> {
  if (!isUuid(id) || !isUuid(runToken)) return false
  if (expected !== undefined && !isUuid(expected.connectionId)) return false
  return tx(deps.pool, async (client) => {
    if (expected !== undefined) {
      // The profile's row first, shared, as the claim takes it. Every change
      // to a connection (a sign-in, needs_reauth, a delete, a stored tool
      // list) takes this row exclusively first (src/core/policy.ts), so it
      // has either committed before the reads below or waits until this
      // transaction ends. The same order as the claim (profile, then call),
      // so the two cannot deadlock; and never call-then-connection, which
      // would deadlock with a delete (it locks the profile, the connection,
      // and then the call rows whose connection_id it sets to null).
      const profileRow = await client.query('SELECT 1 FROM profiles WHERE name = $1 FOR SHARE', [profile])
      if (profileRow.rowCount !== 1) return false
    }
    const call = await lockCall(client, profile, id)
    if (call === null) return false
    if (expected !== undefined) {
      if (call.connectionId !== expected.connectionId) return false
      const connection = await client.query<{ status: string; generation: number; tools: unknown }>(
        'SELECT status, generation, tools FROM connections WHERE id = $1 AND profile = $2 FOR SHARE',
        [expected.connectionId, profile],
      )
      const row = connection.rows[0]
      if (row === undefined || row.status !== 'connected' || row.generation !== expected.generation) return false
      const cached = cachedToolHash(row.tools, call.tool)
      if (cached === null || !cached.equals(expected.toolHash)) return false
    }
    const result = await client.query(
      `UPDATE calls SET dispatched_at = clock_timestamp()
        WHERE id = $1 AND profile = $2 AND status = 'running' AND run_token = $3 AND lease_until > clock_timestamp()`,
      [id, profile, runToken],
    )
    return result.rowCount === 1
  })
}

export type FinishResult =
  /** The outcome is stored; `status` is the call's new status. */
  | { ok: true; status: CallStatus; call: Call }
  /** The run no longer holds the call (wrong or old run token, or the lease passed). Nothing changed. */
  | { ok: false }

/**
 * Stores how a run ended, if the run still holds the call (`run_token`
 * matches and the lease has not passed). `succeeded`, `failed` and `unknown`
 * end the call; a result is sealed and kept for RESULT_KEEP_HOURS. A
 * confirmation form makes the call `needs_confirmation` with a fresh
 * `confirmation_id` and one more round; the form that would be round
 * MAX_CONFIRMATION_ROUNDS makes it `unknown` instead. The form's `expiresAt`
 * moves `expires_at` earlier, never later.
 *
 * `needsReauth` on a failed outcome is the executor's to act on (it changes
 * the connection); the store ignores it.
 */
export async function finishCall(deps: Deps, profile: string, id: string, runToken: string, outcome: Outcome): Promise<FinishResult> {
  if (!isUuid(id) || !isUuid(runToken)) return { ok: false }
  const key = deps.config.historyKey
  return tx(deps.pool, async (client): Promise<FinishResult> => {
    const current = await lockCall(client, profile, id)
    if (current === null) return { ok: false }
    // The guard of every finish. The rounds are compared too, so the count
    // read above is the one the UPDATE changes.
    const guard = `id = $1 AND profile = $2 AND status = 'running' AND run_token = $3 AND lease_until > clock_timestamp() AND rounds = $4`
    const base = [id, profile, runToken, current.rounds]

    let updated
    if (outcome.kind === 'needs_confirmation' && current.rounds + 1 < MAX_CONFIRMATION_ROUNDS) {
      const confirmationId = randomUUID()
      const sealed = seal(key, JSON.stringify(outcome.confirmation), associatedData.call(id, 'confirmation'))
      // An invalid date moves expires_at to the past: the call expires.
      const expiresAt = outcome.expiresAt === undefined ? null : Number.isNaN(outcome.expiresAt.getTime()) ? new Date(0) : outcome.expiresAt
      updated = await client.query<CallRow>(
        `UPDATE calls
            SET status = 'needs_confirmation', rounds = rounds + 1, confirmation_id = $5, confirmation_sealed = $6,
                expires_at = CASE WHEN $7::timestamptz IS NULL THEN expires_at ELSE LEAST(expires_at, $7::timestamptz) END,
                run_token = NULL, lease_until = NULL
          WHERE ${guard}
          RETURNING ${CALL_COLUMNS}`,
        [...base, confirmationId, sealed, expiresAt],
      )
    } else if (outcome.kind === 'needs_confirmation') {
      // One form too many: tool-permit cannot tell what the tool server wants.
      updated = await client.query<CallRow>(
        `UPDATE calls SET status = 'unknown', rounds = rounds + 1, error = 'too_many_confirmations', finished_at = clock_timestamp()
          WHERE ${guard}
          RETURNING ${CALL_COLUMNS}`,
        base,
      )
    } else if (outcome.kind === 'failed') {
      updated = await client.query<CallRow>(
        `UPDATE calls SET status = 'failed', error = $5, finished_at = clock_timestamp()
          WHERE ${guard}
          RETURNING ${CALL_COLUMNS}`,
        [...base, outcome.error],
      )
    } else {
      const result = outcome.result
      const sealed = result === undefined ? null : seal(key, JSON.stringify(result), associatedData.call(id, 'result'))
      updated = await client.query<CallRow>(
        `UPDATE calls
            SET status = $5::text, error = $6, result_sealed = $7, http_status = $9,
                result_expires_at = CASE WHEN $7::bytea IS NULL THEN NULL ELSE clock_timestamp() + make_interval(hours => $8) END,
                finished_at = clock_timestamp()
          WHERE ${guard}
          RETURNING ${CALL_COLUMNS}`,
        [
          ...base,
          outcome.kind,
          outcome.kind === 'unknown' ? outcome.error : null,
          sealed,
          RESULT_KEEP_HOURS,
          outcome.kind === 'succeeded' ? (outcome.httpStatus ?? null) : null,
        ],
      )
    }
    const row = updated.rows[0]
    if (row === undefined) return { ok: false }
    return { ok: true, status: row.status, call: toCall(row) }
  })
}

// ---------------------------------------------------------------------------
// The sweep

export interface SweepCounts {
  /** `pending`, `approved` or `needs_confirmation` past `expires_at`: now `expired`. */
  expired: number
  /** `running` past its lease and never dispatched: now `failed` (`runner_stopped`). */
  runnerStopped: number
  /** `running` past its lease after a dispatch mark: now `unknown`. */
  unknown: number
}

// The sweep's three transitions. A call is in at most one of them. Each is
// used with a WHERE that names the profile (sweep) or one call (settleCall).
const EXPIRE = {
  set: `SET status = 'expired', confirmation_id = NULL, finished_at = clock_timestamp()`,
  guard: `status IN ('pending', 'approved', 'needs_confirmation') AND expires_at <= clock_timestamp()`,
}
// A `running` call without a lease cannot happen; if it did, it is treated
// as one whose lease passed, so it does not stay `running` for ever.
const RUNNER_STOPPED = {
  set: `SET status = 'failed', error = 'runner_stopped', finished_at = clock_timestamp()`,
  guard: `status = 'running' AND dispatched_at IS NULL AND (lease_until IS NULL OR lease_until <= clock_timestamp())`,
}
const STOPPED_AFTER_SEND = {
  set: `SET status = 'unknown', error = 'runner_stopped_after_send', finished_at = clock_timestamp()`,
  guard: `status = 'running' AND dispatched_at IS NOT NULL AND (lease_until IS NULL OR lease_until <= clock_timestamp())`,
}

/**
 * Moves the profile's calls whose time passed to their final state. Runs
 * before the owner's reads and in the daily job (the agents' endpoint uses
 * settleCall for the one call it reads). Nothing depends on it for safety:
 * every guard checks the time itself.
 */
export async function sweep(db: Queryable, profile: string): Promise<SweepCounts> {
  const expired = await db.query(`UPDATE calls ${EXPIRE.set} WHERE profile = $1 AND ${EXPIRE.guard}`, [profile])
  const stopped = await db.query(`UPDATE calls ${RUNNER_STOPPED.set} WHERE profile = $1 AND ${RUNNER_STOPPED.guard}`, [profile])
  const unknown = await db.query(`UPDATE calls ${STOPPED_AFTER_SEND.set} WHERE profile = $1 AND ${STOPPED_AFTER_SEND.guard}`, [profile])
  return { expired: expired.rowCount ?? 0, runnerStopped: stopped.rowCount ?? 0, unknown: unknown.rowCount ?? 0 }
}

/**
 * The sweep for one call: moves it to its final state if its time has passed,
 * with the same guards. Inside a transaction that holds the call's lock, so
 * each guard's clock is read after any wait.
 */
async function settleCall(client: Client, profile: string, id: string): Promise<void> {
  for (const transition of [EXPIRE, RUNNER_STOPPED, STOPPED_AFTER_SEND]) {
    const result = await client.query(`UPDATE calls ${transition.set} WHERE id = $1 AND profile = $2 AND ${transition.guard}`, [id, profile])
    // A call is in at most one of them.
    if (result.rowCount === 1) return
  }
}
