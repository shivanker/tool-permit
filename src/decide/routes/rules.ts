// Rules: allow, ask or deny for a combination of agent, connection and tool,
// where a null field matches anything. How they resolve is in
// src/core/rules.ts. A change is policy: bumpPolicyVersion() first, in the
// same transaction (src/core/policy.ts says why).

import { Hono } from 'hono'
import * as z from 'zod'
import { isUuid } from '../../core/calls.ts'
import { catalogueKind, catalogueTool } from '../../core/catalogue.ts'
import { bumpPolicyVersion } from '../../core/policy.ts'
import type { Deps, RuleAction } from '../../core/types.ts'
import { tx } from '../../db.ts'
import type { Rule, RuleList } from '../api-types.ts'
import { OK, type OwnerEnv, notFound, readBody, refuse, sessionOf } from './http.ts'

// Every field is required; null means "any".
const ruleBody = z.strictObject({
  agentId: z.string().max(64).nullable(),
  connectionId: z.string().max(64).nullable(),
  tool: z.string().max(64).nullable(),
  action: z.enum(['allow', 'ask', 'deny']),
})
const emptyBody = z.strictObject({})

interface RuleRow {
  id: string
  agent_id: string | null
  connection_id: string | null
  tool: string | null
  action: RuleAction
}

function toRule(row: RuleRow): Rule {
  return { id: row.id, agentId: row.agent_id, connectionId: row.connection_id, tool: row.tool, action: row.action }
}

export function ruleRoutes(deps: Deps): Hono<OwnerEnv> {
  const routes = new Hono<OwnerEnv>()

  routes.get('/rules', async (c) => {
    const { profile } = sessionOf(c)
    const result = await deps.pool.query<RuleRow>(
      'SELECT id, agent_id, connection_id, tool, action FROM rules WHERE profile = $1 ORDER BY created_at, id',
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
      // One rule without patterns per combination (a partial unique index with NULLS NOT DISTINCT).
      const saved = await client.query<RuleRow>(
        `INSERT INTO rules (profile, agent_id, connection_id, tool, action) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (profile, agent_id, connection_id, tool) WHERE match IS NULL DO UPDATE SET action = EXCLUDED.action
         RETURNING id, agent_id, connection_id, tool, action`,
        [profile, body.agentId, body.connectionId, body.tool, body.action],
      )
      return toRule(saved.rows[0] as RuleRow)
    })
    deps.log.info('rule_set', { profile, rule: rule.id, action: rule.action })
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
