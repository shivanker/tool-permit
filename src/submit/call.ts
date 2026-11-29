// tools/call: a call of a catalogue tool, or of check_call.
//
// Only the tool's name and the validated arguments go any further. The
// store (createCall) checks the agent, grant, connection, tool, arguments,
// rule and limits in one transaction; this file maps its answer to what the
// agent sees, holds the request while the owner decides, and answers by the
// call's status (answers.ts).

import { randomUUID } from 'node:crypto'
import { type Call, createCall, getAgentCall } from '../core/calls.ts'
import { catalogueKind, catalogueTool, exposedToolName, splitToolName } from '../core/catalogue.ts'
import { cachedToolHash } from '../core/hash.ts'
import { errorName } from '../core/log.ts'
import type { Deps, Runner, ToolResult } from '../core/types.ts'
import { REQUEST_STATEMENT_TIMEOUT_MS, commitWasAttempted, queryWithin } from '../db.ts'
import {
  CHECK_CALL,
  CHECK_CALL_BAD_ARGUMENTS,
  CHECK_CALL_UNAVAILABLE,
  FAILED_BEFORE_CALL,
  NO_SUCH_CALL,
  NO_SUCH_TOOL,
  answerFor,
  failedAfterCall,
  notCertainIfStored,
  refusal,
} from './answers.ts'
import type { Agent } from './auth.ts'
import { holdCall, runWithinHold } from './hold.ts'

/** Tells the owner's devices about a new held call. Sending pushes is built elsewhere. */
export type Notify = (profile: string, call: Call) => Promise<void>

/** How long a push may take before we stop waiting for it. */
const NOTIFY_CAP_MS = 3_000

/** What one request knows besides its body. */
export interface CallContext {
  deps: Deps
  runner: Runner
  notify: Notify
  agent: Agent
  /** When the hold ends, in ms since the epoch on this server: HOLD_SECONDS after the request arrived. */
  deadline: number
  /** Aborts when the client goes away. */
  signal: AbortSignal
}

/**
 * Starts the notifier and returns a promise that settles within
 * NOTIFY_CAP_MS and never rejects. Its failure or slowness never touches the
 * call; the caller awaits it only so that a serverless function does not stop
 * before the push left.
 */
function startNotify(context: CallContext, call: Call): Promise<void> {
  const { deps, agent } = context
  const fields = { agent: agent.name, profile: agent.profile, call: call.id }
  let timer: NodeJS.Timeout | undefined
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      deps.log.warn('notify_slow', fields)
      resolve()
    }, NOTIFY_CAP_MS)
  })
  let sent: Promise<void>
  try {
    sent = context.notify(agent.profile, call).catch((error: unknown) => {
      deps.log.warn('notify_failed', { ...fields, error: errorName(error) })
    })
  } catch (error) {
    deps.log.warn('notify_failed', { ...fields, error: errorName(error) })
    sent = Promise.resolve()
  }
  return Promise.race([sent, cap]).finally(() => clearTimeout(timer))
}

/** Holds if the call is not final, then answers by its status. */
async function holdAndAnswer(context: CallContext, call: Call, exposedName: string): Promise<ToolResult> {
  const { deps, runner, agent, deadline, signal } = context
  const latest = await holdCall(deps, runner, agent, call.id, deadline, signal)
  // The call cannot vanish (calls are never deleted while their agent exists),
  // but if it did, the last thing we knew is the honest answer.
  const final = latest ?? call
  deps.log.info('call_answered', { agent: agent.name, profile: agent.profile, call: final.id, status: final.status })
  return answerFor(final, deps.config.historyKey, exposedName)
}

/** tools/call for a name from tools/list. */
export async function callTool(context: CallContext, name: string, args: unknown): Promise<ToolResult> {
  if (name === CHECK_CALL) return checkCall(context, args)

  const { deps, runner, agent, deadline, signal } = context
  // The id is made here, before the transaction, so that an answer can name
  // the call even when it is not known whether its commit went through.
  const id = randomUUID()
  let call: Call
  // Until createCall has sent its COMMIT, it is certain that nothing was stored.
  try {
    const split = splitToolName(name)
    if (split === null) return NO_SUCH_TOOL
    // One query: the connection must exist, be granted to this agent and be
    // connected, its kind must offer the tool, and its cached tool list (what
    // the tool server last said it has) must have it, as tools/list shows.
    // Every other case gets the same answer at once, before the arguments
    // are checked and before any lock is taken, so neither the text nor the
    // time tells a connection that exists from one that does not.
    // createCall checks all of it again under its locks.
    const connection = await queryWithin<{ id: string; kind: string; tools: unknown }>(
      deps.pool,
      REQUEST_STATEMENT_TIMEOUT_MS,
      `SELECT c.id, c.kind, c.tools FROM connections c
         JOIN grants g ON g.connection_id = c.id AND g.profile = c.profile
        WHERE c.profile = $1 AND c.name = $2 AND g.agent_id = $3 AND c.status = 'connected' AND c.account_sub IS NOT NULL`,
      [agent.profile, split.connectionName, agent.id],
    )
    const found = connection.rows[0]
    const kind = found === undefined ? null : catalogueKind(found.kind, deps.config)
    if (found === undefined || kind === null || catalogueTool(kind, split.toolName) === null) return NO_SUCH_TOOL
    if (cachedToolHash(found.tools, split.toolName) === null) return NO_SUCH_TOOL
    const connectionId = found.id

    const created = await createCall(deps, {
      profile: agent.profile,
      agentId: agent.id,
      connectionId,
      tool: split.toolName,
      arguments: args,
      id,
    })
    if (!created.ok) {
      deps.log.info('call_refused', { agent: agent.name, profile: agent.profile, reason: created.reason })
      return refusal(created.reason, created.detail)
    }
    call = created.call
  } catch (error) {
    if (!commitWasAttempted(error)) {
      deps.log.error('call_create_error', { agent: agent.name, profile: agent.profile, error: errorName(error) })
      return FAILED_BEFORE_CALL
    }
    // The COMMIT was sent and its answer lost: Postgres may have stored the
    // call, and the owner may approve it. Try once to find out; getAgentCall
    // waits for the commit to finish before it says "not found".
    deps.log.error('call_commit_unknown', { agent: agent.name, profile: agent.profile, call: id, error: errorName(error) })
    let found: Call | null
    try {
      found = await getAgentCall(deps, agent.profile, agent.id, id)
    } catch (readError) {
      deps.log.error('call_commit_unresolved', { agent: agent.name, profile: agent.profile, call: id, error: errorName(readError) })
      return notCertainIfStored(id)
    }
    if (found === null) return FAILED_BEFORE_CALL
    call = found
  }

  const exposedName = exposedToolName(call.connectionName, call.tool)
  deps.log.info('call_created', {
    agent: agent.name,
    profile: agent.profile,
    call: call.id,
    connection: call.connectionName,
    tool: call.tool,
    status: call.status,
    args_bytes: call.argsBytes,
  })

  // From here on the call exists, so an error must not claim that it did not run.
  try {
    if (call.status === 'denied') return answerFor(call, deps.config.historyKey, exposedName)

    if (call.status === 'approved') {
      // An allow rule: run it now, within the hold.
      await runWithinHold(deps, runner, agent, call.id, deadline, signal)
      return await holdAndAnswer(context, call, exposedName)
    }

    // pending: tell the owner, and hold.
    const notified = startNotify(context, call)
    try {
      return await holdAndAnswer(context, call, exposedName)
    } finally {
      await notified
    }
  } catch (error) {
    deps.log.error('call_hold_error', { agent: agent.name, profile: agent.profile, call: call.id, error: errorName(error) })
    return failedAfterCall(call.id)
  }
}

/** check_call: the outcome of this agent's own call, held like a tool call. */
async function checkCall(context: CallContext, args: unknown): Promise<ToolResult> {
  const { deps, agent } = context
  // Exactly { id: string }.
  if (
    typeof args !== 'object' ||
    args === null ||
    Array.isArray(args) ||
    Object.keys(args).length !== 1 ||
    typeof (args as { id?: unknown }).id !== 'string'
  ) {
    return CHECK_CALL_BAD_ARGUMENTS
  }
  const id = (args as { id: string }).id

  let call: Call | null
  try {
    // Another agent's call, another profile's call and a made-up id all give null.
    call = await getAgentCall(deps, agent.profile, agent.id, id)
  } catch (error) {
    deps.log.error('check_call_error', { agent: agent.name, profile: agent.profile, error: errorName(error) })
    return CHECK_CALL_UNAVAILABLE
  }
  if (call === null) {
    deps.log.info('check_call_no_such_call', { agent: agent.name, profile: agent.profile })
    return NO_SUCH_CALL
  }

  try {
    return await holdAndAnswer(context, call, exposedToolName(call.connectionName, call.tool))
  } catch (error) {
    deps.log.error('check_call_error', { agent: agent.name, profile: agent.profile, call: call.id, error: errorName(error) })
    return failedAfterCall(call.id)
  }
}
