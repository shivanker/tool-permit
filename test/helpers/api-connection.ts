// A connection of a kind that uses a stored key, made straight in SQL: as it
// is once its key was stored, but with no key in `secrets`. And rules with
// patterns for it.

import { type KeyConnectionKind, type KeyKind, catalogueKind, keyKindTools } from '../../src/core/catalogue.ts'
import type { Match } from '../../src/core/patterns.ts'
import { bumpPolicyVersion } from '../../src/core/policy.ts'
import type { RuleAction } from '../../src/core/types.ts'
import { type Pool, tx } from '../../src/db.ts'

export interface TestApiConnection {
  id: string
  name: string
  url: string
  accountSub: string
}

export function keyKindOf(kind: KeyConnectionKind): KeyKind {
  return catalogueKind(kind, { testGoogleBaseUrl: null }) as KeyKind
}

/** A connected connection of `kind`, with our own definition of `request`, generation 1 and the account `key:1`. */
export async function makeApiConnection(pool: Pool, profile: string, name: string, kind: KeyConnectionKind): Promise<TestApiConnection> {
  const entry = keyKindOf(kind)
  const accountSub = 'key:1'
  const result = await pool.query<{ id: string }>(
    `INSERT INTO connections (profile, name, kind, url, status, account_sub, account, generation, tools, tools_fetched_at)
     VALUES ($1, $2, $3, $4, 'connected', $5, 'test key', 1, $6, clock_timestamp()) RETURNING id`,
    [profile, name, kind, entry.url, accountSub, JSON.stringify(keyKindTools(entry))],
  )
  return { id: result.rows[0]!.id, name, url: entry.url, accountSub }
}

/** Adds a rule with patterns, as the owner's API would: with the policy version bumped first. Returns its id. */
export async function addPatternRule(
  pool: Pool,
  profile: string,
  rule: { connectionId: string; agentId?: string | null; match: Match; action: RuleAction; note?: string | null },
): Promise<string> {
  return tx(pool, async (client) => {
    await bumpPolicyVersion(client, profile)
    const result = await client.query<{ id: string }>(
      `INSERT INTO rules (profile, agent_id, connection_id, tool, match, action, note) VALUES ($1, $2, $3, 'request', $4, $5, $6) RETURNING id`,
      [profile, rule.agentId ?? null, rule.connectionId, JSON.stringify(rule.match), rule.action, rule.note ?? null],
    )
    return result.rows[0]!.id
  })
}
