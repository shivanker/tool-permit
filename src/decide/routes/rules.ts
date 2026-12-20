// Rules: allow, ask or deny for a combination of agent, connection and tool,
// where a null field matches anything, and optionally with patterns (`match`)
// for the request that a call makes. How they resolve is in
// src/core/rules.ts. A change is policy: bumpPolicyVersion() first, in the
// same transaction (src/core/policy.ts says why).

import { Hono } from 'hono'
import * as z from 'zod'
import { isUuid } from '../../core/calls.ts'
import { catalogueKind, catalogueTool } from '../../core/catalogue.ts'
import { type Match, checkMatch } from '../../core/patterns.ts'
import { bumpPolicyVersion } from '../../core/policy.ts'
import { REQUEST_TOOL } from '../../core/request.ts'
import type { Deps, RuleAction } from '../../core/types.ts'
import { type Client, tx } from '../../db.ts'
import type { Rule, RuleList } from '../api-types.ts'
import { OK, type OwnerEnv, notFound, readBody, refuse, sessionOf } from './http.ts'

/** A profile has at most this many rules. */
export const MAX_RULES = 200
/** A connection has at most this many rules with patterns. */
export const MAX_PATTERN_RULES = 50

// Every field is required, so that a rule never says more than its author
// meant. Null means "any", and for `note` none.
const changeBody = z.strictObject({
  action: z.enum(['allow', 'ask', 'deny']),
  // checkMatch() checks what is in it.
  match: z.record(z.string(), z.unknown()).nullable(),
  note: z.string().max(200).nullable(),
})
const ruleBody = changeBody.extend({
  agentId: z.string().max(64).nullable(),
  connectionId: z.string().max(64).nullable(),
  tool: z.string().max(64).nullable(),
})
const emptyBody = z.strictObject({})

interface RuleRow {
  id: string
  agent_id: string | null
  connection_id: string | null
  tool: string | null
  match: Match | null
  action: RuleAction
  note: string | null
}

const RULE_COLUMNS = 'id, agent_id, connection_id, tool, match, action, note'

function toRule(row: RuleRow): Rule {
  return {
    id: row.id,
    agentId: row.agent_id,
    connectionId: row.connection_id,
    tool: row.tool,
    match: row.match,
    action: row.action,
    note: row.note,
  }
}

/** The patterns of a body as JSON text for the database, or null for none. Refuses one that cannot be used. */
function matchJson(match: Record<string, unknown> | null): string | null {
  if (match === null) return null
  const checked = checkMatch(match)
  if (!checked.ok) throw refuse(400, 'invalid_match', checked.error)
  return JSON.stringify(checked.match)
}

/** Refuses if the rules just added to the connection (or to none) took the profile over a limit. The caller holds the profile's lock. */
export async function checkRuleLimits(client: Client, profile: string, connectionId: string | null): Promise<void> {
  const counts = await client.query<{ total: number; patterns: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE connection_id = $2 AND match IS NOT NULL)::int AS patterns
       FROM rules WHERE profile = $1`,
    [profile, connectionId],
  )
  const { total, patterns } = counts.rows[0] as { total: number; patterns: number }
  if (total > MAX_RULES) throw refuse(409, 'too_many_rules', `a profile can have at most ${MAX_RULES} rules`)
  if (patterns > MAX_PATTERN_RULES) {
    throw refuse(409, 'too_many_rules', `a connection can have at most ${MAX_PATTERN_RULES} rules with patterns`)
  }
}

export function ruleRoutes(deps: Deps): Hono<OwnerEnv> {
  const routes = new Hono<OwnerEnv>()

  routes.get('/rules', async (c) => {
    const { profile } = sessionOf(c)
    const result = await deps.pool.query<RuleRow>(
      `SELECT ${RULE_COLUMNS} FROM rules WHERE profile = $1 ORDER BY created_at, id`,
      [profile],
    )
    const answer: RuleList = { rules: result.rows.map(toRule) }
    return c.json(answer)
  })

  routes.put('/rules', async (c) => {
    const { profile } = sessionOf(c)
    const body = await readBody(c, ruleBody)
    // A tool name means something only on one connection.
    if (body.tool !== null && body.connectionId === null) throw refuse(400, 'tool_needs_connection', 'a rule for a tool needs a connection')
    const match = matchJson(body.match)
    // Only a kind that uses a key has this tool, so `unknown_tool` below refuses the others.
    if (match !== null && body.tool !== REQUEST_TOOL) throw refuse(400, 'match_needs_request', `patterns need the tool ${REQUEST_TOOL} of a connection`)

    const rule = await tx(deps.pool, async (client) => {
      await bumpPolicyVersion(client, profile)
      if (body.agentId !== null) {
        const agent = isUuid(body.agentId)
          ? await client.query('SELECT 1 FROM agents WHERE id = $1 AND profile = $2', [body.agentId, profile])
          : null
        if (agent?.rowCount !== 1) throw refuse(400, 'unknown_agent', 'not an agent of this profile')
      }
      if (body.connectionId !== null) {
        const connection = isUuid(body.connectionId)
          ? await client.query<{ kind: string }>('SELECT kind FROM connections WHERE id = $1 AND profile = $2', [body.connectionId, profile])
          : null
        const row = connection?.rows[0]
        if (row === undefined) throw refuse(400, 'unknown_connection', 'not a connection of this profile')
        if (body.tool !== null) {
          const kind = catalogueKind(row.kind, deps.config)
          if (kind === null || catalogueTool(kind, body.tool) === null) throw refuse(400, 'unknown_tool', 'not a tool of this connection')
        }
      }
      // One rule without patterns per combination (a partial unique index with
      // NULLS NOT DISTINCT). A rule with patterns never conflicts: it is added.
      const saved = await client.query<RuleRow>(
        `INSERT INTO rules (profile, agent_id, connection_id, tool, match, action, note) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (profile, agent_id, connection_id, tool) WHERE match IS NULL
           DO UPDATE SET action = EXCLUDED.action, note = EXCLUDED.note
         RETURNING ${RULE_COLUMNS}`,
        [profile, body.agentId, body.connectionId, body.tool, match, body.action, body.note],
      )
      await checkRuleLimits(client, profile, body.connectionId)
      return toRule(saved.rows[0] as RuleRow)
    })
    deps.log.info('rule_set', { profile, rule: rule.id, action: rule.action })
    return c.json(rule)
  })

  routes.put('/rules/:id', async (c) => {
    const { profile } = sessionOf(c)
    const id = c.req.param('id')
    const body = await readBody(c, changeBody)
    const match = matchJson(body.match)
    if (!isUuid(id)) throw notFound()
    const rule = await tx(deps.pool, async (client) => {
      await bumpPolicyVersion(client, profile)
      const found = await client.query<{ has_match: boolean }>(
        'SELECT match IS NOT NULL AS has_match FROM rules WHERE id = $1 AND profile = $2',
        [id, profile],
      )
      const row = found.rows[0]
      if (row === undefined) throw notFound()
      // Without its patterns a rule for a few requests would be one for all of them.
      if (row.has_match !== (match !== null)) {
        throw refuse(400, 'match_added_or_removed', 'a rule keeps having patterns or having none: delete it and make another')
      }
      const saved = await client.query<RuleRow>(
        `UPDATE rules SET action = $3, match = $4, note = $5 WHERE id = $1 AND profile = $2 RETURNING ${RULE_COLUMNS}`,
        [id, profile, body.action, match, body.note],
      )
      return toRule(saved.rows[0] as RuleRow)
    })
    deps.log.info('rule_changed', { profile, rule: rule.id, action: rule.action })
    return c.json(rule)
  })

  routes.delete('/rules/:id', async (c) => {
    const { profile } = sessionOf(c)
    const id = c.req.param('id')
    await readBody(c, emptyBody)
    if (!isUuid(id)) throw notFound()
    await tx(deps.pool, async (client) => {
      await bumpPolicyVersion(client, profile)
      const result = await client.query('DELETE FROM rules WHERE id = $1 AND profile = $2', [id, profile])
      if (result.rowCount !== 1) throw notFound()
    })
    deps.log.info('rule_deleted', { profile, rule: id })
    return c.json(OK)
  })

  return routes
}
