// Agents and their grants. An agent is a key that may use the connections
// it is granted. See docs/design.md, "Tables".
//
// Every change here is policy: it calls bumpPolicyVersion() first, in the
// same transaction (src/core/policy.ts says why). A refusal thrown inside
// the transaction rolls it back, the bump included.

import { Hono } from 'hono'
import * as z from 'zod'
import { newAgentKey } from '../../core/agent-key.ts'
import { isUuid } from '../../core/calls.ts'
import { bumpPolicyVersion } from '../../core/policy.ts'
import type { Deps } from '../../core/types.ts'
import { type Client, type Queryable, tx } from '../../db.ts'
import type { Agent, AgentList, CreatedAgent } from '../api-types.ts'
import { OK, type OwnerEnv, isUniqueViolation, notFound, readBody, refuse, sessionOf } from './http.ts'

/** A profile has at most this many agents. Agents are never deleted, so history keeps their names. */
export const MAX_AGENTS = 20

/** The same pattern as agents.name in the migration. */
export const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/

const createBody = z.strictObject({ name: z.string().regex(NAME_PATTERN, 'must be 1 to 32 of a-z, 0-9 and "-", starting with a letter or digit') })
const grantsBody = z.strictObject({ connectionIds: z.array(z.string().max(64)).max(100) })
const emptyBody = z.strictObject({})

interface AgentRow {
  id: string
  name: string
  disabled: boolean
  created_at: Date
  grants: string[]
}

// The agent's columns and its grants, in one row. `key_hash` is never read here.
const AGENT_SELECT = `
  SELECT a.id, a.name, a.disabled, a.created_at,
         COALESCE(array_agg(g.connection_id::text ORDER BY g.created_at, g.connection_id) FILTER (WHERE g.connection_id IS NOT NULL), '{}') AS grants
    FROM agents a
    LEFT JOIN grants g ON g.agent_id = a.id AND g.profile = a.profile`

function toAgent(row: AgentRow): Agent {
  return { id: row.id, name: row.name, disabled: row.disabled, createdAt: row.created_at.toISOString(), grants: row.grants }
}

async function loadAgent(db: Queryable, profile: string, id: string): Promise<Agent> {
  const result = await db.query<AgentRow>(`${AGENT_SELECT} WHERE a.profile = $1 AND a.id = $2 GROUP BY a.id`, [profile, id])
  const row = result.rows[0]
  if (row === undefined) throw notFound()
  return toAgent(row)
}

/** Locks the agent's row, or refuses with 404 if it is not an agent of this profile. */
async function lockAgent(client: Client, profile: string, id: string): Promise<void> {
  if (!isUuid(id)) throw notFound()
  const found = await client.query('SELECT 1 FROM agents WHERE id = $1 AND profile = $2 FOR UPDATE', [id, profile])
  if (found.rowCount !== 1) throw notFound()
}

export function agentRoutes(deps: Deps): Hono<OwnerEnv> {
  const routes = new Hono<OwnerEnv>()

  routes.get('/agents', async (c) => {
    const { profile } = sessionOf(c)
    const result = await deps.pool.query<AgentRow>(`${AGENT_SELECT} WHERE a.profile = $1 GROUP BY a.id ORDER BY a.created_at, a.id`, [profile])
    const answer: AgentList = { agents: result.rows.map(toAgent) }
    return c.json(answer)
  })

  routes.post('/agents', async (c) => {
    const { profile } = sessionOf(c)
    const body = await readBody(c, createBody)
    // The key exists in clear only in this function and in the answer. Only
    // its hash is stored, and neither is logged.
    const { key, hash } = newAgentKey()

    let agent: Agent
    try {
      agent = await tx(deps.pool, async (client) => {
        // The bump also locks the profile's row, so two creations take turns
        // and the count and the name check below cannot both pass at once.
        await bumpPolicyVersion(client, profile)
        const counts = await client.query<{ total: number; same: number }>(
          'SELECT count(*)::int AS total, count(*) FILTER (WHERE name = $2)::int AS same FROM agents WHERE profile = $1',
          [profile, body.name],
        )
        const { total, same } = counts.rows[0] as { total: number; same: number }
        if (same > 0) throw refuse(409, 'duplicate_name', 'there is an agent with this name already')
        if (total >= MAX_AGENTS) throw refuse(409, 'too_many_agents', `a profile can have at most ${MAX_AGENTS} agents`)
        const inserted = await client.query<{ id: string }>('INSERT INTO agents (profile, name, key_hash) VALUES ($1, $2, $3) RETURNING id', [
          profile,
          body.name,
          hash,
        ])
        return loadAgent(client, profile, (inserted.rows[0] as { id: string }).id)
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw refuse(409, 'duplicate_name', 'there is an agent with this name already')
      throw error
    }

    deps.log.info('agent_created', { profile, agent: agent.id })
    const answer: CreatedAgent = { agent, key, mcpUrl: `${deps.config.mcpOrigin}/mcp/${profile}` }
    return c.json(answer)
  })

  for (const [action, disabled] of [
    ['disable', true],
    ['enable', false],
  ] as const) {
    routes.post(`/agents/:id/${action}`, async (c) => {
      const { profile } = sessionOf(c)
      const id = c.req.param('id')
      await readBody(c, emptyBody)
      await tx(deps.pool, async (client) => {
        await bumpPolicyVersion(client, profile)
        await lockAgent(client, profile, id)
        await client.query('UPDATE agents SET disabled = $3 WHERE id = $1 AND profile = $2', [id, profile, disabled])
      })
      deps.log.info(disabled ? 'agent_disabled' : 'agent_enabled', { profile, agent: id })
      return c.json(OK)
    })
  }

  routes.put('/agents/:id/grants', async (c) => {
    const { profile } = sessionOf(c)
    const id = c.req.param('id')
    const body = await readBody(c, grantsBody)
    const wanted = [...new Set(body.connectionIds)]

    const agent = await tx(deps.pool, async (client) => {
      await bumpPolicyVersion(client, profile)
      await lockAgent(client, profile, id)
      // Every id must be a connection of this profile. One that is not (made
      // up, deleted, or another profile's) refuses the whole request.
      if (!wanted.every(isUuid)) throw refuse(400, 'unknown_connection', 'not a connection of this profile')
      const found = await client.query('SELECT id FROM connections WHERE profile = $1 AND id = ANY($2::uuid[])', [profile, wanted])
      if (found.rowCount !== wanted.length) throw refuse(400, 'unknown_connection', 'not a connection of this profile')

      await client.query('DELETE FROM grants WHERE profile = $1 AND agent_id = $2', [profile, id])
      await client.query(
        'INSERT INTO grants (profile, agent_id, connection_id) SELECT $1, $2, unnest($3::uuid[])',
        [profile, id, wanted],
      )
      return loadAgent(client, profile, id)
    })
    deps.log.info('agent_grants_set', { profile, agent: id, connections: wanted.length })
    return c.json(agent)
  })

  return routes
}
