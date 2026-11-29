// Agents and grants through the API. Guarantee 6: the key is shown once, in
// the answer that creates the agent, and is never stored or logged.

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { parseAgentKey } from '../../src/core/agent-key.ts'
import type { Agent, AgentList, CreatedAgent } from '../../src/decide/api-types.ts'
import { MAX_AGENTS } from '../../src/decide/routes/agents.ts'
import { makeConnection } from '../core/fixtures.ts'
import { json, policyVersion, snapshot, uniqueName, useApiFixture } from './fixture.ts'

const f = useApiFixture()

async function createAgent(name = uniqueName('agent')): Promise<CreatedAgent> {
  const response = await f.alice.browser.request('POST', '/api/agents', { body: { name } })
  expect(response.status).toBe(200)
  const created = await json<CreatedAgent>(response)
  f.secrets.push(created.key)
  return created
}

async function listAgents(): Promise<Agent[]> {
  return (await json<AgentList>(await f.alice.browser.request('GET', '/api/agents'))).agents
}

describe('creating an agent (guarantee 6)', () => {
  it('the key is in the creating answer, and in no other answer, no row and no log line', async () => {
    const created = await createAgent()
    expect(created.key).toMatch(/^tpk_[A-Za-z0-9_-]{43}$/)
    expect(created.mcpUrl).toBe(`${f.config.shared.mcpOrigin}/mcp/alice`)
    expect(created.agent).toEqual({ id: expect.any(String), name: created.agent.name, disabled: false, createdAt: expect.any(String), grants: [] })

    // The list shows the agent, without its key.
    expect((await listAgents()).find((agent) => agent.id === created.agent.id)).toEqual(created.agent)
    // Not in later answers.
    for (const path of ['/api/agents', '/api/me', '/api/connections', '/api/rules', '/api/calls']) {
      const text = await (await f.alice.browser.request('GET', path)).text()
      expect(text).not.toContain(created.key)
    }
    // Not in any column of any row of our tables.
    const dump = await f.db.pool.query(
      `SELECT string_agg(t::text, ' ') AS all FROM (
         SELECT row_to_json(a)::text AS t FROM agents a
         UNION ALL SELECT row_to_json(p)::text FROM profiles p
         UNION ALL SELECT row_to_json(s)::text FROM session s) rows`,
    )
    expect(dump.rows[0].all).not.toContain(created.key)
    // Not in the log (also checked for the whole file after the last test).
    expect(f.logLines.join('\n')).not.toContain(created.key)
    expect(f.logLines.some((line) => line.includes('"agent_created"') && line.includes(created.agent.id))).toBe(true)
  })

  it('the stored hash is the SHA-256 of the key, which the agents\' endpoint looks up', async () => {
    const created = await createAgent()
    const row = await f.db.pool.query<{ key_hash: Buffer }>('SELECT key_hash FROM agents WHERE id = $1', [created.agent.id])
    const expected = createHash('sha256').update(created.key, 'utf8').digest()
    expect(row.rows[0]?.key_hash.equals(expected)).toBe(true)
    expect(parseAgentKey(`Bearer ${created.key}`)?.equals(expected)).toBe(true)
  })

  it('refuses a bad name, and a name that is taken', async () => {
    for (const name of ['', 'Upper', 'under_score', '-dash', 'a'.repeat(33), 'with space']) {
      const response = await f.alice.browser.request('POST', '/api/agents', { body: { name } })
      expect(response.status).toBe(400)
    }
    const created = await createAgent()
    const again = await f.alice.browser.request('POST', '/api/agents', { body: { name: created.agent.name } })
    expect(again.status).toBe(409)
    expect((await json(again)).code).toBe('duplicate_name')
  })

  it('the same name in another profile is fine', async () => {
    const created = await createAgent()
    const response = await f.bob.browser.request('POST', '/api/agents', { body: { name: created.agent.name } })
    expect(response.status).toBe(200)
    f.secrets.push((await json<CreatedAgent>(response)).key)
  })

  it(`a profile has at most ${MAX_AGENTS} agents`, async () => {
    const count = await f.db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM agents WHERE profile = 'alice'`)
    for (let i = count.rows[0]?.n ?? 0; i < MAX_AGENTS; i++) await createAgent()
    const before = await snapshot(f)
    const response = await f.alice.browser.request('POST', '/api/agents', { body: { name: uniqueName('one-too-many') } })
    expect(response.status).toBe(409)
    expect((await json(response)).code).toBe('too_many_agents')
    expect(await snapshot(f)).toEqual(before)
    // Bob has his own limit.
    const bob = await f.bob.browser.request('POST', '/api/agents', { body: { name: uniqueName('bobs') } })
    expect(bob.status).toBe(200)
    f.secrets.push((await json<CreatedAgent>(bob)).key)
  })
})

describe('changing an agent', () => {
  // The limit test above used up alice's agents; these use bob's.
  const bobCreate = async () => {
    const response = await f.bob.browser.request('POST', '/api/agents', { body: { name: uniqueName('agent') } })
    const created = await json<CreatedAgent>(response)
    f.secrets.push(created.key)
    return created.agent
  }
  const bobAgent = async (id: string) =>
    (await json<AgentList>(await f.bob.browser.request('GET', '/api/agents'))).agents.find((agent) => agent.id === id)

  it('a disabled agent shows as disabled, and enabling it again works', async () => {
    const agent = await bobCreate()
    const disabled = await f.bob.browser.request('POST', `/api/agents/${agent.id}/disable`, { body: {} })
    expect(disabled.status).toBe(200)
    expect(await json(disabled)).toEqual({ ok: true })
    expect((await bobAgent(agent.id))?.disabled).toBe(true)
    await f.bob.browser.request('POST', `/api/agents/${agent.id}/enable`, { body: {} })
    expect((await bobAgent(agent.id))?.disabled).toBe(false)
  })

  it('grants replace the agent\'s grants', async () => {
    const agent = await bobCreate()
    const one = await makeConnection(f.db.pool, f.deps, 'bob', uniqueName('gmail'))
    const two = await makeConnection(f.db.pool, f.deps, 'bob', uniqueName('gmail'))
    const put = (connectionIds: string[]) => f.bob.browser.request('PUT', `/api/agents/${agent.id}/grants`, { body: { connectionIds } })

    const both = await json<Agent>(await put([one.id, two.id, one.id]))
    expect([...both.grants].sort()).toEqual([one.id, two.id].sort())
    const onlyTwo = await json<Agent>(await put([two.id]))
    expect(onlyTwo.grants).toEqual([two.id])
    expect((await bobAgent(agent.id))?.grants).toEqual([two.id])
    expect((await json<Agent>(await put([]))).grants).toEqual([])
  })

  it('a grant to a connection that is not the profile\'s refuses the whole request and changes nothing', async () => {
    const agent = await bobCreate()
    const mine = await makeConnection(f.db.pool, f.deps, 'bob', uniqueName('gmail'))
    await f.bob.browser.request('PUT', `/api/agents/${agent.id}/grants`, { body: { connectionIds: [mine.id] } })
    const before = await snapshot(f)
    for (const bad of ['00000000-0000-4000-8000-000000000000', 'not-a-uuid']) {
      const response = await f.bob.browser.request('PUT', `/api/agents/${agent.id}/grants`, { body: { connectionIds: [mine.id, bad] } })
      expect(response.status).toBe(400)
      expect((await json(response)).code).toBe('unknown_connection')
    }
    expect(await snapshot(f)).toEqual(before)
  })

  it('each change bumps the policy version, and a refused change does not', async () => {
    const connection = await makeConnection(f.db.pool, f.deps, 'bob', uniqueName('gmail'))
    let version = await policyVersion(f, 'bob')
    const expectBump = async (by: number) => {
      const now = await policyVersion(f, 'bob')
      expect(now - version).toBe(by)
      version = now
    }
    const agent = await bobCreate()
    await expectBump(1)
    await f.bob.browser.request('POST', `/api/agents/${agent.id}/disable`, { body: {} })
    await expectBump(1)
    await f.bob.browser.request('POST', `/api/agents/${agent.id}/enable`, { body: {} })
    await expectBump(1)
    await f.bob.browser.request('PUT', `/api/agents/${agent.id}/grants`, { body: { connectionIds: [connection.id] } })
    await expectBump(1)
    await f.bob.browser.request('PUT', `/api/agents/${agent.id}/grants`, { body: { connectionIds: ['00000000-0000-4000-8000-000000000000'] } })
    await f.bob.browser.request('POST', '/api/agents', { body: { name: agent.name } })
    await expectBump(0)
  })

  it('a made-up agent id is 404', async () => {
    for (const id of ['00000000-0000-4000-8000-000000000000', 'nope']) {
      expect((await f.bob.browser.request('POST', `/api/agents/${id}/disable`, { body: {} })).status).toBe(404)
      expect((await f.bob.browser.request('PUT', `/api/agents/${id}/grants`, { body: { connectionIds: [] } })).status).toBe(404)
    }
  })
})
