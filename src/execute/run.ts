// Running a call: the join of the call store (src/core/calls.ts) and callTool.
//
//   claim -> fetch the tool list -> check the tool's definition again
//         -> callTool, with the dispatch mark before each request -> finish
//
// For a kind that uses a stored key there is no tool server and no list:
//
//   claim -> callApi, with the dispatch mark before its one request -> finish
//
// The order matters. The claim moves the call to `running` once, with a
// lease, so two runs of one call cannot both go on. Everything between the
// claim and the first request can still end the call as `failed`, because
// nothing was sent. After a dispatch mark, an outcome we cannot explain is
// `unknown`. See docs/design.md, "The call state machine".

import { claimCall, finishCall, getCall, markDispatched } from '../core/calls.ts'
import { catalogueKind } from '../core/catalogue.ts'
import { cachedToolHash } from '../core/hash.ts'
import { errorName } from '../core/log.ts'
import type { NormalisedRequest } from '../core/request.ts'
import type { Deps, Outcome } from '../core/types.ts'
import { callApi } from './api.ts'
import type { ExecuteContext } from './context.ts'
import { refreshTools, type ToolsRefresh } from './tools.ts'
import { callTool } from './upstream.ts'

/**
 * How long a run may take from the claim to its last request. It is inside
 * the lease of the claim (120 s), so a run that is still going has not lost
 * its call.
 */
export const RUN_DEADLINE_MS = 90_000
/** A run stops reading an answer this long after it began, so that it can store the outcome before the lease (120 s) ends. */
const RUN_END_MS = 110_000

export async function runCall(
  ctx: ExecuteContext,
  deps: Deps,
  profile: string,
  callId: string,
  /** Tests pass a short deadline to stand for a process that was frozen. */
  deadlineMs: number = RUN_DEADLINE_MS,
): Promise<void> {
  // The call as it is, for its tool hash. The claim below is what decides
  // whether this run may go on; this read decides nothing.
  const before = await getCall(deps, profile, callId)
  if (before === null || before.status !== 'approved') return

  // This process's clock, to notice that the process was frozen. Times that
  // decide anything are the database's; this one only makes a late run stop.
  // Taken before the claim: the lease starts when the claim commits, and a
  // process frozen between that commit and the next line must not get a
  // fresh deadline.
  const startedAt = Date.now()
  const claim = await claimCall(deps, profile, callId)
  if (claim.kind !== 'claimed') return
  const run = claim.run
  let dispatched = false

  const finish = async (outcome: Outcome): Promise<void> => {
    const finished = await finishCall(deps, profile, callId, run.runToken, outcome)
    if (finished.ok) {
      deps.log.info('call_finished', { profile, call: callId, status: finished.status })
    } else {
      // The lease passed, or the call is no longer ours. The sweep gives it
      // its final state: `failed` if nothing was dispatched, else `unknown`.
      deps.log.warn('call_finish_refused', { profile, call: callId, outcome: outcome.kind })
    }
  }

  const beforeSend = async (): Promise<boolean> => {
    // The dispatch mark: the database says whether this run still holds
    // the call, and whether the connection is still the one the claim
    // checked: the same generation (no new sign-in, no forget), still
    // connected, still there, and still caching the definition the owner
    // approved. A change that commits after the checks above but before
    // this mark is seen here, and nothing is sent.
    const expected = { connectionId: run.connectionId, generation: run.generation, toolHash: before.toolHash }
    if (!(await markDispatched(deps, profile, callId, run.runToken, expected))) return false
    dispatched = true
    // The mark is committed. If this process was frozen until now, the
    // lease may have passed and the owner may already see `unknown`:
    // send nothing. A freeze in the instant between this check and the
    // request cannot be ruled out here; `unknown` therefore means "it
    // may have been sent, or may still be".
    return Date.now() - startedAt < deadlineMs
  }

  try {
    const kind = catalogueKind(run.connectionKind, ctx.shared)
    if (kind?.auth === 'key') {
      const { connectionId, generation } = run
      // The claim read the arguments through this kind's parse().
      const request = run.arguments as NormalisedRequest
      await finish(await callApi(ctx, { profile, connectionId, kind, generation, request, beforeSend, endsAt: startedAt + RUN_END_MS }))
      return
    }

    // What does the tool server say the tool is, now? A definition that
    // changed since the owner saw the card ends the call before anything is
    // sent. Compared with what this run's own fetch saw, not with the cache,
    // which another fetch may have written since.
    let observed: ToolsRefresh
    try {
      observed = await refreshTools(ctx, profile, run.connectionId)
    } catch (error) {
      deps.log.warn('tool_list_unavailable', { profile, call: callId, error: errorName(error) })
      await finish({ kind: 'failed', error: 'tool_list_unavailable' })
      return
    }
    const current = cachedToolHash(observed.tools, run.tool)
    if (current === null || !current.equals(before.toolHash)) {
      await finish({ kind: 'failed', error: 'recheck:tool_hash' })
      return
    }

    const outcome = await callTool(ctx, {
      profile,
      connectionId: run.connectionId,
      generation: run.generation,
      tool: run.tool,
      arguments: run.arguments,
      ...(run.confirmation === null
        ? {}
        : { confirmation: { key: run.confirmation.form.key, requestState: run.confirmation.form.requestState } }),
      beforeSend,
    })
    await finish(outcome)
  } catch (error) {
    // Something of ours broke. If no dispatch mark was set, nothing was sent.
    deps.log.error('run_crashed', { profile, call: callId, error: errorName(error), dispatched })
    await finish(dispatched ? { kind: 'unknown', error: 'unexpected' } : { kind: 'failed', error: 'runner_error' }).catch(
      (finishError: unknown) => {
        deps.log.error('call_finish_failed', { profile, call: callId, error: errorName(finishError) })
      },
    )
  }
}
