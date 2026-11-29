// The hold: keep an agent's request open while the owner decides.
//
// Until the deadline (HOLD_SECONDS after the request arrived), read the call
// with backoff: 250 ms, then half as long again each time, at most 2 s. No
// pub/sub: the pooled Postgres on Neon has no LISTEN, and a short poll costs
// little. The hold ends when the call is final, when the deadline passes, or
// when the client goes away. It never changes the call's status itself: the
// only thing it may do is start a run that nobody else started.
//
// The deadline is a span of time measured on this server (how long we keep
// this one request open). It is never compared with a time in the database;
// `waiting_until` is set from the database's own clock.

import { type Call, getAgentCall, pollAgentCall, startWaiting, stopWaiting } from '../core/calls.ts'
import { errorName } from '../core/log.ts'
import { type Deps, type Runner, isFinal } from '../core/types.ts'
import type { Agent } from './auth.ts'

const FIRST_DELAY_MS = 250
const MAX_DELAY_MS = 2_000
const GROWTH = 1.5

/** Resolves after `ms`, or as soon as `signal` aborts. Never rejects. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, Math.max(0, ms))
    signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * Starts `runner.run` and waits for it until the deadline or the client goes
 * away, whichever comes first. A run that is still going on then goes on: the
 * call is approved, and the owner wanted it to run whether or not an agent
 * waits. A runner that dies is caught by the call's lease, so this never
 * needs to know how the run ended; the caller reads the call.
 */
export async function runWithinHold(
  deps: Deps,
  runner: Runner,
  agent: Agent,
  callId: string,
  deadline: number,
  signal: AbortSignal,
): Promise<void> {
  const run = runner.run(agent.profile, callId).catch((error: unknown) => {
    // run() stores tool-server failures on the call itself; this is a bug or a database error.
    deps.log.error('run_failed', { agent: agent.name, profile: agent.profile, call: callId, error: errorName(error) })
  })
  // The run may outlive this request; the host must let it finish.
  deps.background?.(run)
  await Promise.race([run, sleep(deadline - Date.now(), signal)])
}

export type HoldEnd = 'final' | 'deadline' | 'client_gone'

/**
 * Holds until the call is final, the deadline passes, or `signal` aborts.
 * Returns the call as last read (null if it does not exist for this agent).
 * Throws if the database cannot be read; `waiting_until` is cleared anyway
 * if that is possible.
 */
export async function holdCall(
  deps: Deps,
  runner: Runner,
  agent: Agent,
  callId: string,
  deadline: number,
  signal: AbortSignal,
): Promise<Call | null> {
  let call = await getAgentCall(deps, agent.profile, agent.id, callId)
  if (call === null || isFinal(call.status) || signal.aborted || Date.now() >= deadline) return call

  const startedAt = Date.now()
  let polls = 0
  let end: HoldEnd = 'deadline'
  // Tells the owner's card that an agent is waiting, until the deadline. The
  // deadline does not move, so one write keeps it current; the finally below
  // clears it however the hold ends, unless another request holds the call
  // too. If another request that held it until later ends first, it clears
  // the time (it cannot know of this hold), and a poll below puts it back.
  let waitingUntil = await startWaiting(deps, agent.profile, callId, (deadline - Date.now()) / 1000)
  try {
    let delay = FIRST_DELAY_MS
    // At most one run per hold: if a run returns and the call is still
    // approved, starting another at once would only spin.
    let ranIdle = false
    for (;;) {
      if (call === null) break
      if (isFinal(call.status)) {
        end = 'final'
        break
      }
      if (call.approvedIdle && !ranIdle) {
        // Approved, and nobody claimed it (the server that approved it may
        // have stopped). The claim happens once, so starting a run here is
        // safe even if another runner starts one at the same moment.
        ranIdle = true
        deps.log.info('hold_runs_idle_call', { agent: agent.name, profile: agent.profile, call: callId })
        await runWithinHold(deps, runner, agent, callId, deadline, signal)
      } else {
        const left = deadline - Date.now()
        if (signal.aborted || left <= 0) break
        await sleep(Math.min(delay, left), signal)
        delay = Math.min(delay * GROWTH, MAX_DELAY_MS)
      }
      if (signal.aborted) {
        end = 'client_gone'
        break
      }
      // One statement per poll, unless the call's time has passed (then it settles that call).
      call = await pollAgentCall(deps, agent.profile, agent.id, callId)
      polls += 1
      // The stored time is earlier than this hold's (or gone): another hold
      // ended and cleared it. Put this hold's time back. A write only then.
      const remaining = deadline - Date.now()
      if (
        call !== null &&
        !isFinal(call.status) &&
        waitingUntil !== null &&
        remaining > 0 &&
        (call.waitingUntil === null || call.waitingUntil.getTime() < waitingUntil.getTime())
      ) {
        waitingUntil = (await startWaiting(deps, agent.profile, callId, remaining / 1000)) ?? waitingUntil
      }
    }
  } finally {
    try {
      if (waitingUntil !== null) await stopWaiting(deps, agent.profile, callId, waitingUntil)
    } catch (error) {
      deps.log.warn('hold_clear_failed', { agent: agent.name, profile: agent.profile, call: callId, error: errorName(error) })
    }
    deps.log.info('hold_ended', {
      agent: agent.name,
      profile: agent.profile,
      call: callId,
      end: signal.aborted ? 'client_gone' : end,
      polls,
      held_ms: Date.now() - startedAt,
    })
  }
  return call
}
