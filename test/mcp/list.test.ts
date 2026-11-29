// tools/list: only what the agent may use, in a stable order, with check_call last.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Deps } from '../../src/core/types.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { grant, makeConnection, makeProfiles, setRule } from '../core/fixtures.ts'
import { type KeyedAgent, capturedDeps, fakeRunner, listRequest, makeKeyedAgent, post, submitApp } from './helpers.ts'

let db: TestDatabase
let deps: Deps
let agent: KeyedAgent
let other: KeyedAgent
let lonely: KeyedAgent

beforeAll(async () => {
  db = await createTestDatabase()
  ;({ deps } = capturedDeps(db))
  await makeProfiles(db.pool)
  agent = await makeKeyedAgent(db.pool, 'alice', 'claude')
  other = await makeKeyedAgent(db.pool, 'alice', 'codex')
  lonely = await makeKeyedAgent(db.pool, 'alice', 'lonely')

  // Made out of order, so the test shows the list is sorted by name.
  const b = await makeConnection(db.pool, deps, 'alice', 'b-mail')
  const a = await makeConnection(db.pool, deps, 'alice', 'a-mail')
  await makeConnection(db.pool, deps, 'alice', 'c-not-granted')
  const reauth = await makeConnection(db.pool, deps, 'alice', 'd-reauth')
  const noTool = await makeConnection(db.pool, deps, 'alice', 'e-no-tool')
  const denied = await makeConnection(db.pool, deps, 'alice', 'f-denied')
  const bobs = await makeConnection(db.pool, deps, 'bob', 'bob-mail')

  for (const connection of [b, a, reauth, noTool, denied]) await grant(db.pool, 'alice', agent.id, connection.id)
  await grant(db.pool, 'alice', other.id, denied.id)
  await db.pool.query(`UPDATE connections SET status = 'needs_reauth' WHERE id = $1`, [reauth.id])
  // The tool server no longer lists send_message.
  await db.pool.query(`UPDATE connections SET tools = '[]'::jsonb WHERE id = $1`, [noTool.id])
  // Deny for this agent only.
  await setRule(db.pool, 'alice', { agentId: agent.id, connectionId: denied.id, action: 'deny' })
  // A rule of another profile changes nothing here.
  await setRule(db.pool, 'bob', { connectionId: bobs.id, action: 'deny' })
})

afterAll(async () => {
  await db.drop()
})

async function names(key: string): Promise<string[]> {
  const app = submitApp(deps, fakeRunner(deps))
  const answer = await post(app, 'alice', key, listRequest())
  expect(answer.status).toBe(200)
  return (answer.body?.result?.tools ?? []).map((tool) => tool.name as string)
}

describe('tools/list', () => {
  it('shows only granted, connected connections whose tool list has the tool, sorted, with check_call last', async () => {
    expect(await names(agent.key)).toEqual(['a-mail__send_message', 'b-mail__send_message', 'check_call'])
  })

  it('hides a tool whose rule for this agent is deny, and only for this agent', async () => {
    expect(await names(agent.key)).not.toContain('f-denied__send_message')
    expect(await names(other.key)).toEqual(['f-denied__send_message', 'check_call'])
  })

  it('always has check_call, even with no grants', async () => {
    expect(await names(lonely.key)).toEqual(['check_call'])
  })

  it('is the same on every request', async () => {
    const first = await names(agent.key)
    for (let i = 0; i < 3; i++) expect(await names(agent.key)).toEqual(first)
  })

  it('shows our schema and a description that says the call waits for the owner, and check_call takes exactly { id }', async () => {
    const app = submitApp(deps, fakeRunner(deps))
    const tools = (await post(app, 'alice', agent.key, listRequest())).body?.result?.tools ?? []
    const send = tools.find((tool) => tool.name === 'a-mail__send_message') as Record<string, unknown>
    expect(send.description).toContain('waits for the owner')
    expect(send.description).toContain('receipt')
    const schema = send.inputSchema as { properties: Record<string, unknown>; additionalProperties: unknown }
    expect(Object.keys(schema.properties).sort()).toEqual(['bcc', 'body', 'cc', 'subject', 'to'])
    expect(schema.additionalProperties).toBe(false)
    const check = tools.find((tool) => tool.name === 'check_call') as Record<string, unknown>
    expect(check.inputSchema).toEqual({
      type: 'object',
      properties: { id: { type: 'string', description: expect.any(String) } },
      required: ['id'],
      additionalProperties: false,
    })
    // It may start the one run of an approved call that nobody runs, so it must not claim that it never runs a call.
    expect(check.description).toContain('It never sends a call a second time')
    expect(check.description).not.toContain('never runs')
  })
})
