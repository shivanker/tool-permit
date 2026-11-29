// The per-agent request budget: a token bucket kept in the agent's row.
//
// An agent may make BUDGET_CAPACITY requests at once, and gets back
// BUDGET_REFILL_PER_SECOND each second. Every MCP request takes one. The
// bucket is `agents.tokens` as of `agents.tokens_at`; one UPDATE refills it
// for the time that passed and takes a token, so two requests at once cannot
// both take the last one (the second waits for the first's row lock and then
// sees its result).
//
// The other limits (open calls, bytes of arguments) are checked when a call
// is created, in src/core/calls.ts.

import type { Queryable } from '../db.ts'

export const BUDGET_CAPACITY = 60
export const BUDGET_REFILL_PER_SECOND = 1

/**
 * Takes one request from the agent's budget. True if the request may go on;
 * false if the budget is empty or there is no such agent in the profile.
 */
export async function takeRequest(db: Queryable, profile: string, agentId: string): Promise<boolean> {
  // `clock` is read once, so the refill and the new tokens_at agree. If this
  // statement waited for another request's lock, `clock` can be a little
  // older than the tokens_at that request wrote: GREATEST keeps the elapsed
  // time from going negative and tokens_at from going back.
  const result = await db.query(
    `UPDATE agents a
        SET tokens = LEAST($3::float8, a.tokens + $4::float8 * GREATEST(0, EXTRACT(EPOCH FROM (c.clock - a.tokens_at)))) - 1,
            tokens_at = GREATEST(a.tokens_at, c.clock)
       FROM (SELECT clock_timestamp() AS clock) c
      WHERE a.id = $2 AND a.profile = $1
        AND LEAST($3::float8, a.tokens + $4::float8 * GREATEST(0, EXTRACT(EPOCH FROM (c.clock - a.tokens_at)))) >= 1`,
    [profile, agentId, BUDGET_CAPACITY, BUDGET_REFILL_PER_SECOND],
  )
  return result.rowCount === 1
}
