// Connections: an account at a tool server (Gmail), or a service's API used
// with a key that the owner stores. See docs/design.md, "Connecting Google"
// and "API connections (M2)".
//
// This file owns a connection's name, kind and url, and its tool changes.
// The sign-in columns (`status`, `account*`, `generation`, `tools`) and the
// tokens belong to the execute module, reached through the Executor. The url
// always comes from the catalogue, never from the request.
//
// Creating and deleting a connection is policy: bumpPolicyVersion() first,
// in the same transaction (src/core/policy.ts says why).

import { Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import * as z from 'zod'
import { isUuid } from '../../core/calls.ts'
import { catalogueKind, exposedToolName, shippedRules } from '../../core/catalogue.ts'
import { cachedToolHash } from '../../core/hash.ts'
import { bumpPolicyVersion } from '../../core/policy.ts'
import { resolveRule } from '../../core/rules.ts'
import { ConnectError, type Deps, type Executor, type RuleAction } from '../../core/types.ts'
import { type Queryable, tx } from '../../db.ts'
import type { Connection, ConnectionList, ConnectStarted, OAuthFinished, ToolChange } from '../api-types.ts'
import { NAME_PATTERN } from './agents.ts'
import { OK, type OwnerEnv, isUniqueViolation, notFound, readBody, refuse, sessionOf } from './http.ts'
import { checkRuleLimits } from './rules.ts'

/** A profile has at most this many connections. */
export const MAX_CONNECTIONS = 10

const createBody = z.strictObject({
  kind: z.string().max(32),
  // No underscore, so `<connection>__<tool>` splits one way only.
  name: z.string().regex(NAME_PATTERN, 'must be 1 to 32 of a-z, 0-9 and "-", starting with a letter or digit'),
})
// Loose limits only: the executor knows the shape of each kind's keys.
const keyText = z.string().min(1).max(2048)
const account = z.string().min(1).max(64).optional()
const keyBody = z.union([z.strictObject({ token: keyText, account }), z.strictObject({ accessKeyId: keyText, secretAccessKey: keyText, account })])
const finishBody = z.strictObject({ query: z.string().max(8192) })
const emptyBody = z.strictObject({})

/** How a failed sign-in, or a key that was not stored, answers. The code is safe to show; ConnectError never holds a token. */
const CONNECT_STATUS: Record<ConnectError['code'], ContentfulStatusCode> = {
  not_configured: 409,
  no_such_connection: 404,
  no_such_flow: 400,
  other_account: 409,
  provider_refused: 400,
  wrong_kind: 409,
  invalid_key: 400,
  failed: 400,
}

/** Runs an executor call and turns a ConnectError into its answer. Any other error is a 500. */
async function connecting<T>(work: () => Promise<T>, what: 'sign-in' | 'key' = 'sign-in'): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (!(error instanceof ConnectError)) throw error
    const { code } = error
    let message = `${what}: ${code.replaceAll('_', ' ')}`
    if (code === 'wrong_kind') message = what === 'key' ? 'this connection needs a sign-in, not a key' : 'this connection needs a key, not a sign-in'
    if (code === 'invalid_key') message = 'this does not look like a key of this kind of connection'
    throw refuse(CONNECT_STATUS[code], code, message)
  }
}

interface ConnectionRow {
  id: string
  name: string
  kind: string
  url: string
  status: Connection['status']
  account: string | null
  tools: unknown
  created_at: Date
}

interface ToolChangeRow {
  id: string
  connection_id: string
  tool: string
  added: boolean
  removed: boolean
  seen_at: Date
}

/**
 * The profile's connections, with their tools and unacknowledged tool
 * changes. `onlyId` limits it to one connection.
 */
async function loadConnections(deps: Deps, db: Queryable, profile: string, onlyId: string | null = null): Promise<Connection[]> {
  const connections = await db.query<ConnectionRow>(
    `SELECT id, name, kind, url, status, account, tools, created_at FROM connections
      WHERE profile = $1 AND ($2::uuid IS NULL OR id = $2)
      ORDER BY created_at, id`,
    [profile, onlyId],
  )
  // The rules for all agents (agent_id null): what the connection's page shows next to each tool.
  // A rule with patterns is about some requests, not about the tool.
  const rules = await db.query<{ connection_id: string | null; tool: string | null; action: RuleAction }>(
    'SELECT connection_id, tool, action FROM rules WHERE profile = $1 AND agent_id IS NULL AND match IS NULL',
    [profile],
  )
  const ruleList = rules.rows.map((row) => ({ agentId: null, connectionId: row.connection_id, tool: row.tool, match: null, action: row.action }))
  const changes = await db.query<ToolChangeRow>(
    `SELECT id, connection_id, tool, old_hash IS NULL AS added, new_hash IS NULL AS removed, seen_at FROM tool_changes
      WHERE profile = $1 AND acknowledged_at IS NULL AND ($2::uuid IS NULL OR connection_id = $2)
      ORDER BY seen_at, id`,
    [profile, onlyId],
  )

  return connections.rows.map((row) => {
    const kind = catalogueKind(row.kind, deps.config)
    // The table allows only catalogue kinds.
    if (kind === null) throw new Error('a connection of an unknown kind')
    // Only catalogue tools that the tool server listed exist for agents.
    const tools = kind.tools
      .filter((tool) => cachedToolHash(row.tools, tool.name) !== null)
      .map((tool) => ({
        name: tool.name,
        exposedAs: exposedToolName(row.name, tool.name),
        // An agent id that matches no rule: only the rules for all agents count.
        action: resolveRule(ruleList, { agentId: '', connectionId: row.id, tool: tool.name }),
      }))
    const toolChanges: ToolChange[] = changes.rows
      .filter((change) => change.connection_id === row.id)
      .map((change) => ({
        id: change.id,
        tool: change.tool,
        kind: change.added ? 'added' : change.removed ? 'removed' : 'changed',
        seenAt: change.seen_at.toISOString(),
      }))
    return {
      id: row.id,
      name: row.name,
      kind: kind.kind,
      auth: kind.auth,
      url: row.url,
      status: row.status,
      account: row.account,
      tools,
      toolChanges,
      createdAt: row.created_at.toISOString(),
    }
  })
}

async function loadConnection(deps: Deps, db: Queryable, profile: string, id: string): Promise<Connection> {
  if (!isUuid(id)) throw notFound()
  const [connection] = await loadConnections(deps, db, profile, id)
  if (connection === undefined) throw notFound()
  return connection
}

/** Refuses with 404 unless `id` is a connection of this profile. */
async function requireConnection(db: Queryable, profile: string, id: string): Promise<void> {
  if (!isUuid(id)) throw notFound()
  const found = await db.query('SELECT 1 FROM connections WHERE id = $1 AND profile = $2', [id, profile])
  if (found.rowCount !== 1) throw notFound()
}

export function connectionRoutes(deps: Deps, executor: Executor): Hono<OwnerEnv> {
  const routes = new Hono<OwnerEnv>()

  routes.get('/connections', async (c) => {
    const { profile } = sessionOf(c)
    const answer: ConnectionList = { connections: await loadConnections(deps, deps.pool, profile) }
    return c.json(answer)
  })

  routes.post('/connections', async (c) => {
    const { profile } = sessionOf(c)
    const body = await readBody(c, createBody)
    const kind = catalogueKind(body.kind, deps.config)
    if (kind === null) throw refuse(400, 'unknown_kind', 'there is no such kind of connection')

    let id: string
    try {
      id = await tx(deps.pool, async (client) => {
        await bumpPolicyVersion(client, profile)
        const counts = await client.query<{ total: number; same: number }>(
          'SELECT count(*)::int AS total, count(*) FILTER (WHERE name = $2)::int AS same FROM connections WHERE profile = $1',
          [profile, body.name],
        )
        const { total, same } = counts.rows[0] as { total: number; same: number }
        if (same > 0) throw refuse(409, 'duplicate_name', 'there is a connection with this name already')
        if (total >= MAX_CONNECTIONS) throw refuse(409, 'too_many_connections', `a profile can have at most ${MAX_CONNECTIONS} connections`)
        // The url is the catalogue's. It is what tokens may be sent to.
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO connections (profile, name, kind, url) VALUES ($1, $2, $3, $4) RETURNING id`,
          [profile, body.name, kind.kind, kind.url],
        )
        const connectionId = (inserted.rows[0] as { id: string }).id
        // One statement each, so the list keeps the catalogue's order.
        for (const rule of shippedRules(kind.kind)) {
          await client.query('INSERT INTO rules (profile, connection_id, tool, match, action, note) VALUES ($1, $2, $3, $4, $5, $6)', [
            profile,
            connectionId,
            rule.tool,
            JSON.stringify(rule.match),
            rule.action,
            rule.note,
          ])
        }
        await checkRuleLimits(client, profile, connectionId)
        return connectionId
      })
    } catch (error) {
      if (isUniqueViolation(error)) throw refuse(409, 'duplicate_name', 'there is a connection with this name already')
      throw error
    }
    deps.log.info('connection_created', { profile, connection: id, kind: kind.kind })
    return c.json(await loadConnection(deps, deps.pool, profile, id))
  })

  routes.post('/connections/:id/connect', async (c) => {
    const { profile, sessionId } = sessionOf(c)
    const id = c.req.param('id')
    await readBody(c, emptyBody)
    await requireConnection(deps.pool, profile, id)
    // The session id binds the sign-in to this session: only it can finish it.
    const started = await connecting(() => executor.startConnect(profile, id, sessionId))
    const answer: ConnectStarted = { authorizationUrl: started.authorizationUrl }
    return c.json(answer)
  })

  routes.put('/connections/:id/key', async (c) => {
    const { profile } = sessionOf(c)
    const id = c.req.param('id')
    const { account, ...key } = await readBody(c, keyBody)
    await requireConnection(deps.pool, profile, id)
    // The key goes to the executor and nowhere else: not to a log, not into the answer.
    await connecting(() => executor.setKey(profile, id, key, account ?? null), 'key')
    return c.json(await loadConnection(deps, deps.pool, profile, id))
  })

  routes.post('/oauth/finish', async (c) => {
    const { profile, sessionId } = sessionOf(c)
    const body = await readBody(c, finishBody)
    // The query string that Google sent to /oauth/callback. The executor finds
    // the sign-in by its state, this profile and this session.
    const query = body.query.startsWith('?') ? body.query.slice(1) : body.query
    const finished = await connecting(() => executor.finishConnect(profile, sessionId, new URLSearchParams(query)))
    const answer: OAuthFinished = { connectionId: finished.connectionId }
    return c.json(answer)
  })

  routes.post('/connections/:id/refresh-tools', async (c) => {
    const { profile } = sessionOf(c)
    const id = c.req.param('id')
    await readBody(c, emptyBody)
    await requireConnection(deps.pool, profile, id)
    await connecting(() => executor.refreshTools(profile, id))
    return c.json(await loadConnection(deps, deps.pool, profile, id))
  })

  routes.post('/connections/:id/tool-changes/acknowledge', async (c) => {
    const { profile } = sessionOf(c)
    const id = c.req.param('id')
    await readBody(c, emptyBody)
    await requireConnection(deps.pool, profile, id)
    // Seeing a change does not change what may run (the claim compares tool
    // hashes itself), so this is not a policy change.
    const result = await deps.pool.query(
      `UPDATE tool_changes SET acknowledged_at = clock_timestamp()
        WHERE profile = $1 AND connection_id = $2 AND acknowledged_at IS NULL`,
      [profile, id],
    )
    deps.log.info('tool_changes_acknowledged', { profile, connection: id, count: result.rowCount ?? 0 })
    return c.json(OK)
  })

  routes.delete('/connections/:id', async (c) => {
    const { profile } = sessionOf(c)
    const id = c.req.param('id')
    await readBody(c, emptyBody)
    await requireConnection(deps.pool, profile, id)
    // The tokens first: if this fails, the connection stays and can be deleted again.
    await executor.forget(profile, id)
    const deleted = await tx(deps.pool, async (client) => {
      await bumpPolicyVersion(client, profile)
      // Grants, rules, tool changes, secrets and sign-in flows go with it
      // (ON DELETE CASCADE). Its calls keep their snapshots; their
      // connection_id becomes null, so none of them can run.
      const result = await client.query('DELETE FROM connections WHERE id = $1 AND profile = $2', [id, profile])
      if (result.rowCount !== 1) throw notFound()
      return result.rowCount
    })
    deps.log.info('connection_deleted', { profile, connection: id, rows: deleted })
    return c.json(OK)
  })

  return routes
}
