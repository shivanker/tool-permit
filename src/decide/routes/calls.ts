// The owner's queue and history, and the three decisions: approve, deny and
// answer the tool server's form. See docs/design.md, "The owner's API" and
// "The call state machine".
//
// Every change of a call's status is made by src/core/calls.ts, whose guards
// decide. This file only reads the body, calls the store, runs the call after
// an approval, and shows the call again.

import { Hono } from 'hono'
import * as z from 'zod'
import {
  type Call,
  approveCall,
  confirmCall,
  denyCall,
  getCall,
  listHistory,
  listOpenCalls,
  openCallArguments,
  openCallConfirmation,
  openCallResult,
} from '../../core/calls.ts'
import { parseHexHash } from '../../core/hash.ts'
import { errorName } from '../../core/log.ts'
import { REQUEST_TOOL } from '../../core/request.ts'
import type { Deps, Executor, ToolResult } from '../../core/types.ts'
import type { CallDetail, CallList, CallSummary, RequestArguments } from '../api-types.ts'
import { type OwnerEnv, notFound, readBody, refuse, sessionOf } from './http.ts'

const listQuery = z.strictObject({
  view: z.enum(['open', 'history']).default('open'),
  before: z.string().max(64).optional(),
})

const approveBody = z.strictObject({ bindingHash: z.string().max(128) })
const denyBody = z.strictObject({
  reason: z.string().max(2000).optional(),
  confirmationId: z.string().max(64).optional(),
})
// The only answer to the tool server's form that tool-permit can send.
const confirmBody = z.strictObject({ confirmationId: z.string().max(64), choice: z.literal('ALLOW_ONCE') })

export function callRoutes(deps: Deps, executor: Executor): Hono<OwnerEnv> {
  const routes = new Hono<OwnerEnv>()

  routes.get('/calls', async (c) => {
    const { profile } = sessionOf(c)
    const query = listQuery.safeParse(c.req.query())
    if (!query.success) throw refuse(400, 'invalid_body', 'query: view must be open or history')
    let answer: CallList
    if (query.data.view === 'open') {
      answer = { calls: (await listOpenCalls(deps, profile)).map((call) => toListed(deps, call)), nextBefore: null }
    } else {
      const page = await listHistory(deps, profile, { before: query.data.before ?? null })
      answer = { calls: page.calls.map((call) => toListed(deps, call)), nextBefore: page.nextBefore }
    }
    return c.json(answer)
  })

  routes.get('/calls/:id', async (c) => {
    const { profile } = sessionOf(c)
    const call = await getCall(deps, profile, c.req.param('id'))
    if (call === null) throw notFound()
    return c.json(toDetail(deps, call))
  })

  routes.post('/calls/:id/approve', async (c) => {
    const { profile } = sessionOf(c)
    const id = c.req.param('id')
    const body = await readBody(c, approveBody)

    const result = await approveCall(deps, profile, id, body.bindingHash)
    if (!result.ok) {
      if (result.call === null) throw notFound()
      // Approved earlier and never run (the server stopped between the
      // approval and the claim): "Send now" only runs it. The hash on the
      // screen must still be the call's. The claim checks everything again,
      // and happens once, so a second runner does nothing.
      const resumable = result.reason === 'wrong_status' && result.call.status === 'approved'
      if (!resumable) throw refuse(409, result.reason)
      const shown = parseHexHash(body.bindingHash)
      if (shown === null || !shown.equals(result.call.bindingHash)) throw refuse(409, 'binding_mismatch')
    }

    await executor.run(profile, id)
    return c.json(await detailAfter(deps, profile, id))
  })

  routes.post('/calls/:id/deny', async (c) => {
    const { profile } = sessionOf(c)
    const id = c.req.param('id')
    const body = await readBody(c, denyBody)
    const result = await denyCall(deps, profile, id, { reason: body.reason ?? null, confirmationId: body.confirmationId ?? null })
    if (!result.ok) {
      if (result.call === null) throw notFound()
      throw refuse(409, result.reason)
    }
    deps.log.info('call_denied', { profile, call: id })
    return c.json(toDetail(deps, result.call))
  })

  routes.post('/calls/:id/confirm', async (c) => {
    const { profile } = sessionOf(c)
    const id = c.req.param('id')
    const body = await readBody(c, confirmBody)
    const result = await confirmCall(deps, profile, id, body.confirmationId, body.choice)
    if (!result.ok) {
      if (result.call === null) throw notFound()
      throw refuse(409, result.reason)
    }
    // The call is `approved` again; the run sends the retry with the answer.
    await executor.run(profile, id)
    return c.json(await detailAfter(deps, profile, id))
  })

  return routes
}

/** The call read again after a run, which may have changed it. */
async function detailAfter(deps: Deps, profile: string, id: string): Promise<CallDetail> {
  const call = await getCall(deps, profile, id)
  if (call === null) throw notFound()
  return toDetail(deps, call)
}

/**
 * Opens one sealed column. One that does not open is shown as null and logged
 * by name; the rest of the card still shows.
 */
function opened<T>(deps: Deps, call: Call, column: string, open: (key: Buffer, call: Call) => T | null): T | null {
  try {
    return open(deps.config.historyKey, call)
  } catch (error) {
    deps.log.error('call_column_unreadable', { profile: call.profile, call: call.id, column, error: errorName(error) })
    return null
  }
}

/** A call in a list. Only a request's arguments and result are opened for it. */
function toListed(deps: Deps, call: Call): CallSummary {
  if (call.tool !== REQUEST_TOOL) return toSummary(call, null, null)
  return toSummary(call, opened(deps, call, 'args_sealed', openCallArguments), opened(deps, call, 'result_sealed', openCallResult))
}

function toSummary(call: Call, args: Record<string, unknown> | null, result: ToolResult | null): CallSummary {
  // Only the kinds that use a key have this tool.
  const isRequest = call.tool === REQUEST_TOOL
  let request: CallSummary['request'] = null
  if (isRequest && args !== null) {
    const { method, host, path } = args as RequestArguments
    request = { method, host, path }
  }
  return {
    id: call.id,
    agent: call.agentName,
    connection: call.connectionName,
    account: call.account,
    tool: call.tool,
    card: isRequest ? 'request' : 'mail',
    request,
    httpStatus: isRequest && result !== null ? httpStatusOf(result) : null,
    status: call.status,
    decidedBy: call.decidedBy,
    decidedAt: iso(call.decidedAt),
    denyReason: call.denyReason,
    error: call.error,
    createdAt: call.createdAt.toISOString(),
    expiresAt: call.expiresAt.toISOString(),
    finishedAt: iso(call.finishedAt),
    agentWaiting: call.agentWaiting,
  }
}

/** The status in the result of a request: one text block whose first line is `HTTP <status>`. */
function httpStatusOf(result: ToolResult): number | null {
  const [block, ...more] = result.content as { type?: unknown; text?: unknown }[]
  if (more.length > 0 || block?.type !== 'text' || typeof block.text !== 'string') return null
  const status = /^HTTP ([0-9]{3})(?:\n|$)/.exec(block.text)?.[1]
  return status === undefined ? null : Number(status)
}

/**
 * The full card. A call whose arguments do not open cannot run: the claim
 * opens them again and fails the call if they do not open.
 */
function toDetail(deps: Deps, call: Call): CallDetail {
  const args = opened(deps, call, 'args_sealed', openCallArguments)
  const result = opened(deps, call, 'result_sealed', openCallResult)

  // The form is stored after the owner answered it too (the retry needs it),
  // but it is a form to answer only while the call is `needs_confirmation`.
  let confirmation: CallDetail['confirmation'] = null
  if (call.status === 'needs_confirmation' && call.confirmationId !== null) {
    const form = opened(deps, call, 'confirmation_sealed', openCallConfirmation)
    if (form !== null) {
      confirmation = {
        id: call.confirmationId,
        message: form.message,
        question: form.question,
        allowLabel: form.allowLabel,
        round: call.rounds,
      }
    }
  }

  return {
    ...toSummary(call, args, result),
    bindingHash: call.bindingHash.toString('hex'),
    arguments: args,
    confirmation,
    result,
    resultExpired: call.resultExpired,
  }
}

function iso(date: Date | null): string | null {
  return date === null ? null : date.toISOString()
}
