// Step 2 of a request: who is calling. The agent key decides; nothing that
// the agent sends in the body (clientInfo, _meta) does.

import { bearerKeyHash } from '../core/agent-key.ts'
import type { Deps } from '../core/types.ts'
import { REQUEST_STATEMENT_TIMEOUT_MS, queryWithin } from '../db.ts'

/** The agent a request belongs to, from its key. */
export interface Agent {
  id: string
  name: string
  profile: string
}

const PROFILE_NAME = /^[a-z][a-z0-9-]{0,31}$/

/**
 * The agent whose key is in the `Authorization` header, if it exists, is
 * enabled and belongs to `profile` (the profile in the path). Null for every
 * kind of failure, so that the caller answers all of them in the same way.
 * Throws only if the database cannot be asked: the caller refuses then too.
 */
export async function findAgent(deps: Pick<Deps, 'pool' | 'config'>, profile: string, authorization: string | undefined): Promise<Agent | null> {
  const hash = bearerKeyHash(authorization)
  if (hash === null || !PROFILE_NAME.test(profile)) return null
  // One statement for every well-formed key and profile, so that no answer
  // (401, or 503 with the database down) and no timing tells which profiles
  // are configured. The key, the profile and the enabled flag are checked
  // together, so the answer cannot tell which of them was wrong.
  const result = await queryWithin<{ id: string; name: string; profile: string }>(
    deps.pool,
    REQUEST_STATEMENT_TIMEOUT_MS,
    'SELECT id, name, profile FROM agents WHERE key_hash = $1 AND profile = $2 AND NOT disabled',
    [hash, profile],
  )
  // A profile that was taken out of the configuration keeps its rows, for
  // history, but its agents' keys stop working.
  if (!deps.config.profiles.some((item) => item.name === profile)) return null
  return result.rows[0] ?? null
}
