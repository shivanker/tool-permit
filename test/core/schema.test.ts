// What the tables themselves enforce for API connections and rules with
// patterns (migrations/0006_api_connections.sql), against a real Postgres.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { makeAgent, makeProfiles } from './fixtures.ts'

let db: TestDatabase
let agentId: string
let connectionId: string

const insertRule = (rule: { agentId?: string; connectionId?: string | null; tool?: string | null; match?: unknown; note?: string }) =>
  db.pool.query(`INSERT INTO rules (profile, agent_id, connection_id, tool, action, match, note) VALUES ('alice', $1, $2, $3, 'ask', $4, $5)`, [
    rule.agentId ?? null,
    rule.connectionId === undefined ? connectionId : rule.connectionId,
    rule.tool === undefined ? 'request' : rule.tool,
    rule.match === undefined ? null : JSON.stringify(rule.match),
    rule.note ?? null,
  ])

beforeAll(async () => {
  db = await createTestDatabase()
  await makeProfiles(db.pool)
  agentId = await makeAgent(db.pool, 'alice', 'claude')
  const made = await db.pool.query<{ id: string }>(
    `INSERT INTO connections (profile, name, kind, url) VALUES ('alice', 'api', 'github', 'https://api.github.com') RETURNING id`,
  )
  connectionId = made.rows[0]!.id
})

afterAll(async () => {
  await db.drop()
})

describe('the tables for API connections', () => {
  it('connections take the five kinds and no other', async () => {
    const insert = (kind: string) => db.pool.query(`INSERT INTO connections (profile, name, kind, url) VALUES ('bob', $1, $1, 'https://x.test')`, [kind])
    for (const kind of ['gmail', 'github', 'vercel', 'cloudflare', 'aws']) await insert(kind)
    await expect(insert('drive')).rejects.toThrow(/connections_kind_check/)
  })

  it('secrets take oauth_tokens and api_key and no other', async () => {
    const insert = (kind: string) =>
      db.pool.query(`INSERT INTO secrets (connection_id, profile, kind, generation, sealed) VALUES ($1, 'alice', $2, 1, '\\x00')`, [connectionId, kind])
    for (const kind of ['oauth_tokens', 'api_key']) await insert(kind)
    await expect(insert('password')).rejects.toThrow(/secrets_kind_check/)
  })

  it('a rule with patterns needs a connection and a tool, and its match is an object', async () => {
    await expect(insertRule({ match: { path: '/x' }, tool: null })).rejects.toThrow(/rules_match_needs_tool/)
    await expect(insertRule({ match: { path: '/x' }, tool: null, connectionId: null })).rejects.toThrow(/rules_match_needs_tool/)
    // JSON null is not SQL null: it would be a rule with patterns that has none.
    for (const match of [null, 'x', ['x']]) await expect(insertRule({ match })).rejects.toThrow(/check constraint/)
    await expect(insertRule({ match: { path: '/x' }, note: 'x'.repeat(201) })).rejects.toThrow(/check constraint/)
  })

  it('a combination has one rule without patterns, and any number with', async () => {
    await insertRule({})
    await expect(insertRule({})).rejects.toThrow(/rules_one_per_combination/)
    await insertRule({ agentId })
    await expect(insertRule({ agentId })).rejects.toThrow(/rules_one_per_combination/)
    await insertRule({ match: { path: '/a' } })
    await insertRule({ match: { path: '/a' } })
    await insertRule({ match: { path: '/b' }, agentId })
  })
})
