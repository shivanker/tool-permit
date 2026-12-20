// Fetches a tool server's tool list and records what changed. A kind that uses
// a stored key has no tool server: its list is our own definition, and
// nothing is fetched.
//
// Google answers tools/list without a token, so no token is sent. Each tool is
// stored in `connections.tools` as { name, hash, definition }, with the hash
// in hex. A tool whose hash changed, a new tool and a tool that is gone each
// get a row in `tool_changes`, and the policy version goes up, so a claim
// that read the old hashes and this change never overlap. See docs/design.md,
// "The rechecks at the claim".
//
// Two fetches can overlap (two runs, or a run and the owner's refresh). The
// newer one wins: `tools_fetched_at` is the database time at which the stored
// list's fetch began, and a fetch stores its list only if it began later than
// that. An older fetch that answers late therefore cannot put back a
// definition that a newer fetch already replaced. And each caller gets the
// list its own fetch saw, whether stored or not: a run compares the tool's
// hash with that, not with the cache, which another fetch may have written
// in between.

import { catalogueKind, keyKindTools } from '../core/catalogue.ts'
import { bumpPolicyVersion } from '../core/policy.ts'
import { ConnectError } from '../core/types.ts'
import { tx } from '../db.ts'
import { connectClient, type ExecuteContext, loadConnection } from './context.ts'
import { createGuardedFetch } from './fetch.ts'
import { type CachedTool, type ToolDefinition, toolDefinitionHash } from '../core/hash.ts'

/**
 * Limits for one fetch of the tool list, over all its pages together: the
 * SDK walks the pages itself, and would otherwise give each page its own
 * timeout and its own 1 MiB (fetch.ts), up to 64 pages. Past any of these the
 * fetch fails, and nothing is stored.
 */
export interface ListLimits {
  /** From the first request to the last byte of the last page. */
  deadlineMs: number
  /** The bodies of all pages together. */
  maxBytes: number
  /** The most pages. */
  maxPages: number
}

export const LIST_LIMITS: ListLimits = { deadlineMs: 20_000, maxBytes: 1024 * 1024, maxPages: 8 }

/** What refreshTools changed. */
export interface ToolsDiff {
  added: string[]
  changed: string[]
  removed: string[]
}

/** What one refreshTools saw and did. */
export interface ToolsRefresh {
  /** The tool list this fetch received, whether or not it was stored. */
  tools: CachedTool[]
  /** False if a fetch that began later had already stored its list; then nothing was stored or recorded. */
  stored: boolean
  /** What changed in the stored list. Empty if not stored. */
  diff: ToolsDiff
}

/** The tool server's whole list, as it says it now. */
async function fetchList(ctx: ExecuteContext, url: string, limits: ListLimits): Promise<CachedTool[]> {
  // The guard keeps the deadline and the byte budget for all pages together,
  // and shows the SDK only complete answers, each exactly one response with
  // the id of its request (fetch.ts): a list is never taken from a stream
  // that breaks off, runs over, or answers twice.
  const guard = createGuardedFetch({
    connectionUrl: url,
    endpoints: ctx.endpoints,
    budget: { maxBytes: limits.maxBytes, deadlineMs: limits.deadlineMs },
  })
  let fetched: CachedTool[]
  try {
    const client = await connectClient(url, guard.fetch, undefined, limits.maxPages)
    try {
      // The SDK's timeout applies to each page; the guard's deadline, to all of them.
      const { tools } = await client.listTools(undefined, { timeout: limits.deadlineMs, cacheMode: 'bypass' })
      fetched = tools.map((tool) => {
        const definition: ToolDefinition = { name: tool.name }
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
  return fetched
}

export async function refreshTools(
  ctx: ExecuteContext,
  profile: string,
  connectionId: string,
  /** Tests pass shorter limits. */
  limits: ListLimits = LIST_LIMITS,
): Promise<ToolsRefresh> {
  const connection = await loadConnection(ctx.pool, profile, connectionId)
  const kind = connection === null ? null : catalogueKind(connection.kind, ctx.shared)
  if (connection === null || kind === null) throw new ConnectError('no_such_connection', 'no such connection')
  if (connection.url !== kind.url) throw new ConnectError('failed', 'the connection does not point at its tool server')

  // When this fetch began, by the database clock. As text: a JS Date would
  // drop the microseconds, and two fetches can begin within a millisecond.
  const began = await ctx.pool.query<{ now: string }>('SELECT clock_timestamp()::text AS now')
  const startedAt = began.rows[0]!.now

  const fetched = kind.auth === 'key' ? keyKindTools(kind) : await fetchList(ctx, connection.url, limits)

  const outcome = await tx(ctx.pool, async (client): Promise<{ stored: boolean; diff: ToolsDiff }> => {
    // The profile's lock first, as src/core/policy.ts asks (the same lock its
    // bump takes), then the connection's row.
    await client.query('SELECT 1 FROM profiles WHERE name = $1 FOR NO KEY UPDATE', [profile])
    const locked = await client.query<{ tools: CachedTool[]; first: boolean; older: boolean }>(
      `SELECT tools, tools_fetched_at IS NULL AS first,
              (tools_fetched_at IS NULL OR tools_fetched_at < $3::timestamptz) AS older
         FROM connections WHERE id = $1 AND profile = $2 FOR UPDATE`,
      [connectionId, profile, startedAt],
    )
    const row = locked.rows[0]
    if (row === undefined) throw new ConnectError('no_such_connection', 'no such connection')
    // A fetch that began later has stored its list already: ours is older.
    if (!row.older) return { stored: false, diff: { added: [], changed: [], removed: [] } }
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
    if (!row.first) {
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
      'UPDATE connections SET tools = $3::jsonb, tools_fetched_at = $4::timestamptz WHERE id = $1 AND profile = $2',
      [connectionId, profile, JSON.stringify(fetched), startedAt],
    )
    if (result.added.length + result.changed.length + result.removed.length > 0) {
      await bumpPolicyVersion(client, profile)
    }
    return { stored: true, diff: result }
  })
  const { diff } = outcome
  ctx.log.info('execute.tools_refreshed', {
    profile,
    connection: connectionId,
    tools: fetched.length,
    stored: outcome.stored,
    added: diff.added.length,
    changed: diff.changed.length,
    removed: diff.removed.length,
  })
  return { tools: fetched, stored: outcome.stored, diff }
}
