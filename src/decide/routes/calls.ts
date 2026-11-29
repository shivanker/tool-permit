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
import type { Deps, Executor } from '../../core/types.ts'
import type { CallDetail, CallList, CallSummary } from '../api-types.ts'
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
      answer = { calls: (await listOpenCalls(deps, profile)).map(toSummary), nextBefore: null }
    } else {
      const page = await listHistory(deps, profile, { before: query.data.before ?? null })
      answer = { calls: page.calls.map(toSummary), nextBefore: page.nextBefore }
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

function toSummary(call: Call): CallSummary {
  return {
    id: call.id,
    agent: call.agentName,
    connection: call.connectionName,
    account: call.account,
    tool: call.tool,
    // M1's catalogue has one card: every tool is a mail tool.
    card: 'mail',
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

/**
 * The full card. A sealed column that does not open is shown as null and
 * logged by name; the rest of the card still shows. Such a call cannot run:
 * the claim opens the arguments again and fails the call if they do not open.
 */
function toDetail(deps: Deps, call: Call): CallDetail {
  const key = deps.config.historyKey
  const unreadable = (column: string, error: unknown) => {
    deps.log.error('call_column_unreadable', { profile: call.profile, call: call.id, column, error: errorName(error) })
  }

  let args: CallDetail['arguments'] = null
  try {
    args = openCallArguments(key, call)
  } catch (error) {
    unreadable('args_sealed', error)
  }

  let result: CallDetail['result'] = null
  try {
    result = openCallResult(key, call)
  } catch (error) {
    unreadable('result_sealed', error)
  }

  // The form is stored after the owner answered it too (the retry needs it),
  // but it is a form to answer only while the call is `needs_confirmation`.
  let confirmation: CallDetail['confirmation'] = null
  if (call.status === 'needs_confirmation' && call.confirmationId !== null) {
    try {
      const form = openCallConfirmation(key, call)
      if (form !== null) {
        confirmation = {
          id: call.confirmationId,
          message: form.message,
          question: form.question,
          allowLabel: form.allowLabel,
          round: call.rounds,
        }
      }
    } catch (error) {
      unreadable('confirmation_sealed', error)
    }
  }

  return {
    ...toSummary(call),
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
