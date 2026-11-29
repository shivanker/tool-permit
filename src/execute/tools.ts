// Fetches a tool server's tool list and records what changed.
//
// Google answers tools/list without a token, so no token is sent. Each tool is
// stored in `connections.tools` as { name, hash, definition }, with the hash
// in hex. A tool whose hash changed, a new tool and a tool that is gone each
// get a row in `tool_changes`, and the policy version goes up, so a claim
// that read the old hashes and this change never overlap. See docs/design.md,
// "The rechecks at the claim".

import { catalogueKind } from '../core/catalogue.ts'
import { bumpPolicyVersion } from '../core/policy.ts'
import { ConnectError } from '../core/types.ts'
import { tx } from '../db.ts'
import { connectClient, type ExecuteContext, loadConnection } from './context.ts'
import { createGuardedFetch } from './fetch.ts'
import { toolDefinitionHash } from '../core/hash.ts'

const LIST_TIMEOUT_MS = 30_000

export interface StoredTool {
  name: string
  /** toolDefinitionHash of the definition, in hex. */
  hash: string
  definition: { name: string; description?: string; inputSchema?: unknown; annotations?: unknown }
}

/** What refreshTools changed. */
export interface ToolsDiff {
  added: string[]
  changed: string[]
  removed: string[]
}

export async function refreshTools(ctx: ExecuteContext, profile: string, connectionId: string): Promise<ToolsDiff> {
  const connection = await loadConnection(ctx.pool, profile, connectionId)
  const kind = connection === null ? null : catalogueKind(connection.kind, ctx.shared)
  if (connection === null || kind === null) throw new ConnectError('no_such_connection', 'no such connection')
  if (connection.url !== kind.url) throw new ConnectError('failed', 'the connection does not point at its tool server')

  const guard = createGuardedFetch({ connectionUrl: connection.url, endpoints: ctx.endpoints })
  let fetched: StoredTool[]
  try {
    const client = await connectClient(connection.url, guard.fetch)
    try {
      const { tools } = await client.listTools(undefined, { timeout: LIST_TIMEOUT_MS, cacheMode: 'bypass' })
      fetched = tools.map((tool) => {
        const definition: StoredTool['definition'] = { name: tool.name }
        if (tool.description !== undefined) definition.description = tool.description
        if (tool.inputSchema !== undefined) definition.inputSchema = tool.inputSchema
        if (tool.annotations !== undefined) definition.annotations = tool.annotations
        return { name: tool.name, hash: toolDefinitionHash(definition).toString('hex'), definition }
      })
    } finally {
      await client.close().catch(() => {})
    }
  } finally {
    guard.close()
  }
  if (new Set(fetched.map((tool) => tool.name)).size !== fetched.length) {
    // Two tools with one name: which one would a call reach? Refuse the list.
    throw new Error('the tool server lists a tool name twice')
  }

  const diff = await tx(ctx.pool, async (client) => {
    const locked = await client.query<{ tools: StoredTool[]; tools_fetched_at: Date | null }>(
      'SELECT tools, tools_fetched_at FROM connections WHERE id = $1 AND profile = $2 FOR UPDATE',
      [connectionId, profile],
    )
    const row = locked.rows[0]
    if (row === undefined) throw new ConnectError('no_such_connection', 'no such connection')
    const before = new Map(row.tools.map((tool) => [tool.name, tool.hash]))
    const after = new Map(fetched.map((tool) => [tool.name, tool.hash]))
    const result: ToolsDiff = { added: [], changed: [], removed: [] }
    for (const [name, hash] of after) {
      const old = before.get(name)
      if (old === undefined) result.added.push(name)
      else if (old !== hash) result.changed.push(name)
    }
    for (const name of before.keys()) if (!after.has(name)) result.removed.push(name)

    // The first list of a connection is not a change: there was nothing to
    // compare it with, and the owner has seen nothing yet.
    if (row.tools_fetched_at !== null) {
      const changes = [
        ...result.added.map((name) => [name, null, after.get(name)!] as const),
        ...result.changed.map((name) => [name, before.get(name)!, after.get(name)!] as const),
        ...result.removed.map((name) => [name, before.get(name)!, null] as const),
      ]
      for (const [tool, oldHash, newHash] of changes) {
        await client.query(
          `INSERT INTO tool_changes (profile, connection_id, tool, old_hash, new_hash)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            profile,
            connectionId,
            tool,
            oldHash === null ? null : Buffer.from(oldHash, 'hex'),
            newHash === null ? null : Buffer.from(newHash, 'hex'),
          ],
        )
      }
    }
    await client.query(
      'UPDATE connections SET tools = $3::jsonb, tools_fetched_at = clock_timestamp() WHERE id = $1 AND profile = $2',
      [connectionId, profile, JSON.stringify(fetched)],
    )
    if (result.added.length + result.changed.length + result.removed.length > 0) {
      await bumpPolicyVersion(client, profile)
    }
    return result
  })
  ctx.log.info('execute.tools_refreshed', {
    profile,
    connection: connectionId,
    tools: fetched.length,
    added: diff.added.length,
    changed: diff.changed.length,
    removed: diff.removed.length,
  })
  return diff
}
