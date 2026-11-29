// refreshTools: the tool list, its hashes, and the record of what changed.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { toolDefinitionHash } from '../../src/core/hash.ts'
import { createLogger } from '../../src/core/log.ts'
import type { ExecuteContext } from '../../src/execute/context.ts'
import { createExecuteContext } from '../../src/execute/index.ts'
import { refreshTools } from '../../src/execute/tools.ts'
import { toolList } from '../fake-google/tools.ts'
import { connectionRow, expectCleanLog, type Harness, policyVersion, startHarness } from './harness.ts'

let h: Harness
let ctx: ExecuteContext

beforeAll(async () => {
  h = await startHarness()
  ctx = createExecuteContext({ config: h.config.shared, pool: h.db.pool, log: createLogger((line) => h.log.push(line)) }, h.config.execute)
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
  test('a list longer than 1 MiB is refused and nothing is stored', async () => {
    const connectionId = await h.createConnection()
    await h.executor.refreshTools('alice', connectionId)
    const before = await connectionRow(h, connectionId)
    h.fake.switches.toolsList = 'oversized'
    await expect(h.executor.refreshTools('alice', connectionId)).rejects.toThrow()
    expect(await connectionRow(h, connectionId)).toEqual(before)
  })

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

  test('of two overlapping fetches, the one that began later wins: an older answer that arrives late is not stored', async () => {
    const connectionId = await h.createConnection()
    await h.executor.refreshTools('alice', connectionId)
    const hashOf = (revision: number) => toolDefinitionHash(toolList(revision)[0] as never).toString('hex')

    // The older fetch sees revision 1 and is held.
    h.fake.switches.toolRevision = 1
    const hold = h.fake.holdNextToolsList()
    const older = refreshTools(ctx, 'alice', connectionId)
    await hold.arrived
    // The newer fetch sees revision 2 and stores it.
    h.fake.switches.toolRevision = 2
    const newer = await refreshTools(ctx, 'alice', connectionId)
    expect(newer.stored).toBe(true)
    // The older one answers last.
    hold.release()
    const late = await older
    expect(late.stored).toBe(false)
    expect(late.diff).toEqual({ added: [], changed: [], removed: [] })
    // It still says what it saw.
    expect(late.tools[0]!.hash).toBe(hashOf(1))
    // And the cache holds the newer definition, with one change recorded (0 -> 2).
    expect((await connectionRow(h, connectionId)).tools[0]!.hash).toBe(hashOf(2))
    expect((await changes(connectionId)).map((change) => change.new_hash?.toString('hex'))).toEqual([hashOf(2)])
  })

  // A list is taken as "what the tool server says now" only from a complete,
  // unambiguous answer: the SDK takes the first answer of a stream and would
  // not notice what follows it.
  test.each([
    ['a first answer, then a stream that breaks off', 'answer_then_cut'],
    ['a first answer, then a stream that runs over 1 MiB', 'answer_then_oversized'],
    ['a first answer, then a second answer with another list', 'two_answers'],
  ] as const)('%s is refused, and the stored list stays as it was', async (_name, toolsList) => {
    const connectionId = await h.createConnection()
    await h.executor.refreshTools('alice', connectionId)
    const before = await connectionRow(h, connectionId)
    // The first answer differs from what is stored, so storing it would show.
    h.fake.switches.toolRevision = 1
    h.fake.switches.toolsList = toolsList
    await expect(h.executor.refreshTools('alice', connectionId)).rejects.toThrow()
    expect(await connectionRow(h, connectionId)).toEqual(before)
    expect(await changes(connectionId)).toEqual([])
  })

  test('a list of a few pages within the limits is stored whole', async () => {
    const connectionId = await h.createConnection()
    h.fake.switches.toolsListPaging = { pages: 3, delayMs: 20, padBytes: 1_000 }
    await h.executor.refreshTools('alice', connectionId)
    expect((await connectionRow(h, connectionId)).tools.map((tool) => tool.name)).toEqual([
      'send_message',
      'reply',
      'forward',
      'filler_2',
      'filler_3',
    ])
  })

  test.each([
    // Each page is far below 1 MiB; together (4 x 300 KiB after the first) they are above it.
    ['pages that together pass 1 MiB', { pages: 5, delayMs: 0, padBytes: 300 * 1024 }],
    ['more than 8 pages', { pages: 9, delayMs: 0, padBytes: 10 }],
  ] as const)('a list of %s is refused, and the stored list stays as it was', async (_name, paging) => {
    const connectionId = await h.createConnection()
    await h.executor.refreshTools('alice', connectionId)
    const before = await connectionRow(h, connectionId)
    h.fake.switches.toolsListPaging = paging
    await expect(h.executor.refreshTools('alice', connectionId)).rejects.toThrow()
    expect(await connectionRow(h, connectionId)).toEqual(before)
  })

  test('one deadline covers every page: pages that each come in time but together take too long are refused', async () => {
    const connectionId = await h.createConnection()
    await h.executor.refreshTools('alice', connectionId)
    const before = await connectionRow(h, connectionId)
    // Six pages of 300 ms against a deadline of 1 s (20 s in production).
    h.fake.switches.toolsListPaging = { pages: 6, delayMs: 300, padBytes: 10 }
    const started = Date.now()
    await expect(refreshTools(ctx, 'alice', connectionId, { deadlineMs: 1_000, maxBytes: 1024 * 1024, maxPages: 8 })).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(1_500)
    expect(await connectionRow(h, connectionId)).toEqual(before)
  })

  test('a connection of another profile is refused like one that does not exist', async () => {
    const connectionId = await h.createConnection('bob')
    await expect(h.executor.refreshTools('alice', connectionId)).rejects.toMatchObject({ code: 'no_such_connection' })
    expect(h.fake.requests).toEqual([])
  })
})
