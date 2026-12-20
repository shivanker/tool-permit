// Rules: whether a call is allowed, held for the owner, or denied.
//
// A rule names an agent, a connection and a tool, each of which may be null
// ("any"). For one call, the rules without patterns resolve first:
//   1. take the rules that match (a null field matches anything);
//   2. the rule with the most non-null fields wins;
//   3. if several are tied, the most restrictive wins: deny, then ask, then allow;
//   4. with no rule, the answer is ask.
// A rule can also have patterns (`match`) for the request that a call of the
// `request` tool makes. Such rules say more than one without, so if any
// matches, the strictest of them wins over an ask or an allow. A deny from
// the rules without patterns stands: no pattern opens it again.
// See docs/design.md, "Rules" and "Rules with patterns".

import type { Queryable } from '../db.ts'
import { type Match, checkMatch, matchesRequest } from './patterns.ts'
import type { NormalisedRequest } from './request.ts'
import type { RuleAction } from './types.ts'

export interface Rule {
  agentId: string | null
  connectionId: string | null
  tool: string | null
  /** Patterns for the request, or null for a rule that says nothing about it. */
  match: Match | null
  action: RuleAction
}

/** What a call is: an agent using one tool of one connection. */
export interface RuleTarget {
  agentId: string
  connectionId: string
  /** The tool's name at the tool server. */
  tool: string
  /**
   * The request of a call of the `request` tool. Without it (a tool list, a
   * call of another tool) the rules with patterns do not count.
   */
  request?: NormalisedRequest | undefined
}

/** Lower is stricter. */
const STRICTNESS: Record<RuleAction, number> = { deny: 0, ask: 1, allow: 2 }

function matches(rule: Rule, target: RuleTarget): boolean {
  return (
    (rule.agentId === null || rule.agentId === target.agentId) &&
    (rule.connectionId === null || rule.connectionId === target.connectionId) &&
    (rule.tool === null || rule.tool === target.tool)
  )
}

function specificity(rule: Rule): number {
  return (rule.agentId === null ? 0 : 1) + (rule.connectionId === null ? 0 : 1) + (rule.tool === null ? 0 : 1)
}

/** Resolves the rules for one call. Pure: `rules` may hold rules that do not match; they are ignored. */
export function resolveRule(rules: readonly Rule[], target: RuleTarget): RuleAction {
  let best: Rule | null = null
  for (const rule of rules) {
    if (rule.match !== null || !matches(rule, target)) continue
    if (
      best === null ||
      specificity(rule) > specificity(best) ||
      (specificity(rule) === specificity(best) && STRICTNESS[rule.action] < STRICTNESS[best.action])
    ) {
      best = rule
    }
  }
  const { request } = target
  if (request === undefined || best?.action === 'deny') return best?.action ?? 'ask'

  let strictest: RuleAction | null = null
  for (const rule of rules) {
    if (rule.match === null || !matches(rule, target)) continue
    // A rule that could not change the answer is not matched at all.
    if (strictest !== null && STRICTNESS[rule.action] >= STRICTNESS[strictest]) continue
    if (matchesRequest(rule.match, request)) strictest = rule.action
  }
  return strictest ?? best?.action ?? 'ask'
}

/**
 * Reads the profile's rules that can match the call and resolves them. Run it
 * inside the transaction that acts on the answer, so the rules cannot change
 * in between (the claim holds the profile's lock while it reads). Throws if a
 * stored rule cannot be read: it might be one that denies.
 */
export async function loadRuleAction(db: Queryable, profile: string, target: RuleTarget): Promise<RuleAction> {
  const result = await db.query<{ agent_id: string | null; connection_id: string | null; tool: string | null; match: unknown; action: RuleAction }>(
    `SELECT agent_id, connection_id, tool, match, action FROM rules
      WHERE profile = $1
        AND (agent_id IS NULL OR agent_id = $2)
        AND (connection_id IS NULL OR connection_id = $3)
        AND (tool IS NULL OR tool = $4)
        AND (match IS NULL OR $5)`,
    [profile, target.agentId, target.connectionId, target.tool, target.request !== undefined],
  )
  const rules = result.rows.map((row) => ({
    agentId: row.agent_id,
    connectionId: row.connection_id,
    tool: row.tool,
    match: row.match === null ? null : storedMatch(row.match),
    action: row.action,
  }))
  return resolveRule(rules, target)
}

function storedMatch(value: unknown): Match {
  const checked = checkMatch(value)
  if (!checked.ok) throw new Error('a stored rule cannot be read')
  return checked.match
}
