// The daily job (the Vercel cron, the timer in node.ts, and `cli.ts prune`).
//
// For each profile: sweep the calls whose time passed, clear results after
// `result_expires_at` (24 hours after the call finished), and clear the
// arguments and confirmation forms of calls that finished more than 30 days
// ago. Then delete expired sign-in flows and setup links. The decision record
// of a call (who, what tool, when, the hashes, the outcome) stays.
//
// Nothing depends on this job for safety: every read of a result checks
// `result_expires_at` itself, and every transition checks its own time.

import { sweep } from './calls.ts'
import type { Deps } from './types.ts'

/** Arguments and confirmation forms are kept this long after a call finished. */
export const ARGUMENTS_KEEP_DAYS = 30

export interface PruneCounts extends Record<string, number> {
  expired: number
  runnerStopped: number
  unknown: number
  results: number
  arguments: number
  oauthFlows: number
  setupTokens: number
}

/** Runs the daily job and returns how many rows each step changed. */
export async function prune(deps: Deps): Promise<PruneCounts> {
  const counts: PruneCounts = { expired: 0, runnerStopped: 0, unknown: 0, results: 0, arguments: 0, oauthFlows: 0, setupTokens: 0 }
  const profiles = await deps.pool.query<{ name: string }>('SELECT name FROM profiles ORDER BY name')

  for (const { name: profile } of profiles.rows) {
    const swept = await sweep(deps.pool, profile)
    counts.expired += swept.expired
    counts.runnerStopped += swept.runnerStopped
    counts.unknown += swept.unknown

    const results = await deps.pool.query(
      `UPDATE calls SET result_sealed = NULL
        WHERE profile = $1 AND result_sealed IS NOT NULL AND result_expires_at <= clock_timestamp()`,
      [profile],
    )
    counts.results += results.rowCount ?? 0

    const args = await deps.pool.query(
      `UPDATE calls SET args_sealed = NULL, confirmation_sealed = NULL
        WHERE profile = $1 AND (args_sealed IS NOT NULL OR confirmation_sealed IS NOT NULL)
          AND finished_at <= clock_timestamp() - make_interval(days => $2)`,
      [profile, ARGUMENTS_KEEP_DAYS],
    )
    counts.arguments += args.rowCount ?? 0

    const flows = await deps.pool.query('DELETE FROM oauth_flows WHERE profile = $1 AND expires_at <= clock_timestamp()', [profile])
    counts.oauthFlows += flows.rowCount ?? 0

    const tokens = await deps.pool.query('DELETE FROM setup_tokens WHERE profile = $1 AND expires_at <= clock_timestamp()', [profile])
    counts.setupTokens += tokens.rowCount ?? 0
  }

  return counts
}
