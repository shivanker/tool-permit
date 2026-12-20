// Rows for the call store's tests: profiles, agents, connections, grants and
// rules, made straight in SQL. The owner's API that makes them for real is
// built elsewhere; these helpers make only what the tests need.

import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { catalogueKind } from '../../src/core/catalogue.ts'
import { toolDefinitionHash } from '../../src/core/hash.ts'
import { createLogger } from '../../src/core/log.ts'
import { bumpPolicyVersion } from '../../src/core/policy.ts'
import type { Deps, RuleAction } from '../../src/core/types.ts'
import { type Pool, tx } from '../../src/db.ts'
import { syncProfiles } from '../../src/migrate.ts'
import { testConfig } from '../helpers/config.ts'
import type { TestDatabase } from '../helpers/db.ts'

/** A definition of send_message as a tool server might list it. */
export const SEND_MESSAGE_DEFINITION = {
  name: 'send_message',
  description: 'Sends an email.',
  inputSchema: { type: 'object', properties: { to: { type: 'array' } } },
  annotations: { destructiveHint: true },
}

export const SEND_ARGS = { to: ['friend@example.com'], subject: 'A secret subject', body: 'The secret body text.' }

export function testDeps(db: TestDatabase, overrides: Record<string, string | undefined> = {}): Deps {
  return { config: testConfig(db.url, overrides).shared, pool: db.pool, log: createLogger(() => {}) }
}

export async function makeProfiles(pool: Pool): Promise<void> {
  await syncProfiles(pool, [
    { name: 'alice', displayName: 'Alice' },
    { name: 'bob', displayName: 'Bob' },
  ])
}

export async function makeAgent(pool: Pool, profile: string, name: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    'INSERT INTO agents (profile, name, key_hash) VALUES ($1, $2, $3) RETURNING id',
    [profile, name, randomBytes(32)],
  )
  return (result.rows[0] as { id: string }).id
}

export interface TestConnection {
  id: string
  url: string
  accountSub: string
}

/** A connected Gmail connection whose cached tool list has send_message. */
export async function makeConnection(pool: Pool, deps: Deps, profile: string, name: string): Promise<TestConnection> {
  const url = (catalogueKind('gmail', deps.config) as { url: string }).url
  const accountSub = `sub-${randomBytes(4).toString('hex')}`
  const tools = [{ name: 'send_message', hash: toolDefinitionHash(SEND_MESSAGE_DEFINITION).toString('hex'), definition: SEND_MESSAGE_DEFINITION }]
  const result = await pool.query<{ id: string }>(
    `INSERT INTO connections (profile, name, kind, url, status, account_sub, account, generation, tools, tools_fetched_at)
     VALUES ($1, $2, 'gmail', $3, 'connected', $4, 'owner@example.com', 1, $5, clock_timestamp()) RETURNING id`,
    [profile, name, url, accountSub, JSON.stringify(tools)],
  )
  return { id: (result.rows[0] as { id: string }).id, url, accountSub }
}

export async function grant(pool: Pool, profile: string, agentId: string, connectionId: string): Promise<void> {
  await pool.query('INSERT INTO grants (profile, agent_id, connection_id) VALUES ($1, $2, $3)', [profile, agentId, connectionId])
}

/** Sets a rule as the owner's API would: with the policy version bumped in the same transaction. */
export async function setRule(
  pool: Pool,
  profile: string,
  rule: { agentId?: string | null; connectionId?: string | null; tool?: string | null; action: RuleAction },
): Promise<void> {
  await tx(pool, async (client) => {
    await bumpPolicyVersion(client, profile)
    await client.query(
      `INSERT INTO rules (profile, agent_id, connection_id, tool, action) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (profile, agent_id, connection_id, tool) WHERE match IS NULL DO UPDATE SET action = EXCLUDED.action`,
      [profile, rule.agentId ?? null, rule.connectionId ?? null, rule.tool ?? null, rule.action],
    )
  })
}

/** Runs SQL with the policy version bumped first, as every change to agents, grants, rules and connections must. */
export async function policyChange(pool: Pool, profile: string, sql: string, params: unknown[]): Promise<void> {
  await tx(pool, async (client) => {
    await bumpPolicyVersion(client, profile)
    await client.query(sql, params)
  })
}

/** A connection of its own, outside the pool, to hold locks while another connection waits. */
export async function separateClient(db: TestDatabase): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: db.url })
  await client.connect()
  return client
}

/**
 * Waits until `count` backends of this database are waiting for a lock. This
 * makes race tests deterministic: hold a lock, start the racers, wait until
 * they all wait, then release.
 */
export async function waitForLockWaiters(pool: Pool, count: number): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    )
    if ((result.rows[0] as { n: number }).n >= count) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`fewer than ${count} backends waited for a lock`)
}

/** A full set: profiles, one agent of alice's with a granted, connected Gmail connection. */
export async function makeWorld(db: TestDatabase) {
  const deps = testDeps(db)
  await makeProfiles(db.pool)
  const suffix = randomBytes(3).toString('hex')
  const agentId = await makeAgent(db.pool, 'alice', `agent-${suffix}`)
  const connection = await makeConnection(db.pool, deps, 'alice', `gmail-${suffix}`)
  await grant(db.pool, 'alice', agentId, connection.id)
  return { deps, agentId, connection }
}
