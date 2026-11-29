// refreshTools: the tool list, its hashes, and the record of what changed.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { toolDefinitionHash } from '../../src/execute/tool-hash.ts'
import { toolList } from '../fake-google/tools.ts'
import { connectionRow, expectCleanLog, type Harness, policyVersion, startHarness } from './harness.ts'

let h: Harness

beforeAll(async () => {
  h = await startHarness()
})
afterAll(async () => {
  expectCleanLog(h)
  await h.stop()
})
beforeEach(() => {
  h.fake.reset()
})

const changes = async (connectionId: string) =>
  (
    await h.db.pool.query<{ tool: string; old_hash: Buffer | null; new_hash: Buffer | null }>(
      'SELECT tool, old_hash, new_hash FROM tool_changes WHERE connection_id = $1 ORDER BY seen_at, tool',
      [connectionId],
    )
  ).rows

describe('the tool list', () => {
  test('is fetched without a token, and each definition is stored with its hash', async () => {
    const connectionId = await h.createConnection()
    await h.executor.refreshTools('alice', connectionId)
    const row = await connectionRow(h, connectionId)
    expect(row.tools_fetched_at).not.toBeNull()
    const sendMessage = toolList(0)[0] as { name: string; description: string; inputSchema: unknown; annotations: unknown }
    expect(row.tools.map((tool) => tool.name)).toEqual(['send_message', 'reply', 'forward'])
    expect(row.tools[0]!.hash).toBe(toolDefinitionHash(sendMessage).toString('hex'))
    const [request] = h.fake.requests.filter((item) => item.path === '/mcp/v1')
    expect(request!.headers.authorization).toBeUndefined()
    // The first list is not a change.
    expect(await changes(connectionId)).toEqual([])
  })

  test('a changed definition is recorded in tool_changes, changes the stored hash and the policy version', async () => {
    const connectionId = await h.createConnection()
    await h.executor.refreshTools('alice', connectionId)
    const before = await connectionRow(h, connectionId)
    const version = await policyVersion(h)

    h.fake.switches.toolRevision = 1
    await h.executor.refreshTools('alice', connectionId)
    const after = await connectionRow(h, connectionId)
    expect(after.tools[0]!.hash).not.toBe(before.tools[0]!.hash)
    expect(after.tools[1]!.hash).toBe(before.tools[1]!.hash)
    expect(await changes(connectionId)).toEqual([
      { tool: 'send_message', old_hash: Buffer.from(before.tools[0]!.hash, 'hex'), new_hash: Buffer.from(after.tools[0]!.hash, 'hex') },
    ])
    expect(await policyVersion(h)).toBe(version + 1)
  })

  test('an unchanged list records nothing and leaves the policy version alone', async () => {
    const connectionId = await h.createConnection()
    await h.executor.refreshTools('alice', connectionId)
    const version = await policyVersion(h)
    await h.executor.refreshTools('alice', connectionId)
    expect(await changes(connectionId)).toEqual([])
    expect(await policyVersion(h)).toBe(version)
  })

  test('a connection of another profile is refused like one that does not exist', async () => {
    const connectionId = await h.createConnection('bob')
    await expect(h.executor.refreshTools('alice', connectionId)).rejects.toMatchObject({ code: 'no_such_connection' })
    expect(h.fake.requests).toEqual([])
  })
})
