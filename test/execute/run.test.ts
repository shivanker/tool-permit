// A call's whole run against the fake Google and Postgres: the call store's
// claim and finish joined with the request to the tool server.
// Guarantees 1 (a held call reaches the tool server only after the approval,
// and its result is recorded), 9 (an approval is bound to the last tool
// definition seen), 12 (Google's form), 26 and 27 (one tools/call per approval).

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { approveCall, confirmCall, createCall, getCall, openCallConfirmation, openCallResult } from '../../src/core/calls.ts'
import { createLogger } from '../../src/core/log.ts'
import { bumpPolicyVersion } from '../../src/core/policy.ts'
import type { Deps } from '../../src/core/types.ts'
import { tx } from '../../src/db.ts'
import { googleEndpoints } from '../../src/execute/google.ts'
import { runCall } from '../../src/execute/run.ts'
import { grant, makeAgent } from '../core/fixtures.ts'
import { expectCleanLog, type Harness, startHarness } from './harness.ts'

let h: Harness
let deps: Deps
let agentId: string
let connectionId: string

beforeAll(async () => {
  h = await startHarness()
  deps = { config: h.config.shared, pool: h.db.pool, log: createLogger((line) => h.log.push(line)) }
  connectionId = await h.createConnection()
  await h.connect(connectionId)
  agentId = await makeAgent(h.db.pool, 'alice', 'runner')
  await grant(h.db.pool, 'alice', agentId, connectionId)
})
afterAll(async () => {
  expectCleanLog(h)
  await h.stop()
})
beforeEach(async () => {
  h.fake.reset()
  h.fake.switches.confirmationRounds = 0
  // reset() puts the fake's tool definitions back; make the cached list agree,
  // so each test starts from a connection that knows the current definitions.
  await h.executor.refreshTools('alice', connectionId)
  h.fake.requests.length = 0
})

/** A held call for send_message, as the agents' endpoint would make it. */
async function held(args = h.mailArgs()) {
  const made = await createCall(deps, { profile: 'alice', agentId, connectionId, tool: 'send_message', arguments: args })
  if (!made.ok) throw new Error(`not created: ${made.reason}`)
  return { call: made.call, args }
}

async function approved(args = h.mailArgs()) {
  const { call } = await held(args)
  const result = await approveCall(deps, 'alice', call.id, call.bindingHash.toString('hex'))
  if (!result.ok) throw new Error(`not approved: ${result.reason}`)
  return { call: result.call, args }
}

const read = async (id: string) => (await getCall(deps, 'alice', id))!
const toolCalls = () => h.fake.toolCalls().length

describe('a run', () => {
  test('a call that is not approved yet is not sent', async () => {
    const { call } = await held()
    await h.executor.run('alice', call.id)
    expect(toolCalls()).toBe(0)
    expect(h.fake.sentMail).toHaveLength(0)
    expect((await read(call.id)).status).toBe('pending')
  })

  test('an approved call is sent once, with the approved arguments, and its result is stored', async () => {
    const { call, args } = await approved()
    await h.executor.run('alice', call.id)

    expect(toolCalls()).toBe(1)
    expect(h.fake.sentMail).toHaveLength(1)
    expect(h.fake.sentMail[0]!.arguments).toEqual(args)
    const after = await read(call.id)
    expect(after.status).toBe('succeeded')
    expect(openCallResult(h.config.shared.historyKey, after)?.content).toBeDefined()

    // A second run of a finished call sends nothing.
    await h.executor.run('alice', call.id)
    expect(toolCalls()).toBe(1)
  })

  test('two runs at once send one request', async () => {
    const { call } = await approved()
    await Promise.all([h.executor.run('alice', call.id), h.executor.run('alice', call.id), h.executor.run('alice', call.id)])
    expect(toolCalls()).toBe(1)
    expect(h.fake.sentMail).toHaveLength(1)
    expect((await read(call.id)).status).toBe('succeeded')
  })

  test('a run of another profile\'s call does nothing', async () => {
    const { call } = await approved()
    await h.executor.run('bob', call.id)
    expect(toolCalls()).toBe(0)
    expect((await read(call.id)).status).toBe('approved')
  })

  test('Google\'s form stops the run; the owner\'s answer sends the same call again with ALLOW_ONCE', async () => {
    h.fake.switches.confirmationRounds = 1
    const { call, args } = await approved()
    await h.executor.run('alice', call.id)

    const waiting = await read(call.id)
    expect(waiting.status).toBe('needs_confirmation')
    expect(h.fake.sentMail).toHaveLength(0)
    const form = openCallConfirmation(h.config.shared.historyKey, waiting)!
    expect(form.key).toBe('approval_choice')
    expect(form.message.length).toBeGreaterThan(0)

    // Nothing answers the form without the owner: another run does nothing.
    await h.executor.run('alice', call.id)
    expect(toolCalls()).toBe(1)

    const confirmed = await confirmCall(deps, 'alice', call.id, waiting.confirmationId!, 'ALLOW_ONCE')
    expect(confirmed.ok).toBe(true)
    await h.executor.run('alice', call.id)

    expect(toolCalls()).toBe(2)
    expect(h.fake.sentMail).toHaveLength(1)
    const [first, second] = h.fake.toolCalls()
    const firstParams = (first!.body as { params: Record<string, unknown> }).params
    const secondParams = (second!.body as { params: Record<string, unknown> }).params
    expect(secondParams.arguments).toEqual(firstParams.arguments)
    expect(secondParams.arguments).toMatchObject({ to: args.to, subject: args.subject, body: args.body })
    expect(secondParams.requestState).toBe(form.requestState)
    expect(secondParams.inputResponses).toEqual({ approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } } })
    expect(firstParams.inputResponses).toBeUndefined()
    expect((await read(call.id)).status).toBe('succeeded')
  })

  test('a tool definition that changed after the approval fails the call, and nothing is sent', async () => {
    const { call } = await approved()
    h.fake.switches.toolRevision = 2
    await h.executor.run('alice', call.id)

    expect(toolCalls()).toBe(0)
    expect(h.fake.sentMail).toHaveLength(0)
    const after = await read(call.id)
    expect(after.status).toBe('failed')
    expect(after.error).toBe('recheck:tool_hash')
    const changes = await h.db.pool.query(`SELECT tool FROM tool_changes WHERE connection_id = $1 AND tool = 'send_message'`, [connectionId])
    expect(changes.rowCount).toBeGreaterThan(0)

    // A new call, made for the new definition, goes through.
    const next = await approved()
    await h.executor.run('alice', next.call.id)
    expect((await read(next.call.id)).status).toBe('succeeded')
  })

  test('the run compares the definition its own fetch saw, even if a newer fetch stored the old one meanwhile', async () => {
    const { call } = await approved()
    // The run's fetch sees a changed definition, and is held.
    h.fake.switches.toolRevision = 2
    const hold = h.fake.holdNextToolsList()
    const running = h.executor.run('alice', call.id)
    await hold.arrived
    // Meanwhile a fetch that began later sees the old definition again and stores it.
    h.fake.switches.toolRevision = 0
    await h.executor.refreshTools('alice', connectionId)
    hold.release()
    await running

    expect(toolCalls()).toBe(0)
    expect(h.fake.sentMail).toHaveLength(0)
    expect((await read(call.id)).error).toBe('recheck:tool_hash')
  })

  test('a run that wakes after its deadline sends nothing, though its dispatch mark is set', async () => {
    const { call } = await approved()
    const ctx = {
      pool: h.db.pool,
      log: deps.log,
      shared: h.config.shared,
      config: h.config.execute,
      endpoints: googleEndpoints(h.config.shared.testGoogleBaseUrl),
    }
    // A deadline of 0 stands for a process that was frozen past its time.
    await runCall(ctx, deps, 'alice', call.id, 0)
    expect(toolCalls()).toBe(0)
    expect(h.fake.sentMail).toHaveLength(0)
    const row = await h.db.pool.query('SELECT dispatched_at FROM calls WHERE id = $1', [call.id])
    const after = await read(call.id)
    expect({ status: after.status, error: after.error, dispatched: row.rows[0].dispatched_at !== null }).toEqual({
      status: 'failed',
      error: 'not_dispatched',
      dispatched: true,
    })
  })

  test('the deadline counts from before the claim: a process frozen as the claim commits sends nothing', async () => {
    const { call } = await approved()
    // A pool whose first COMMIT (the claim's: the run's first transaction)
    // returns only after 400 ms, as if the process froze right after the
    // claim committed.
    let frozen = false
    const pool = new Proxy(h.db.pool, {
      get(target, name) {
        if (name !== 'connect') return Reflect.get(target, name, target)
        // pool.query calls connect with a callback; only tx() calls it without.
        return async (...callback: unknown[]) => {
          if (callback.length > 0) return (target.connect as (...a: unknown[]) => unknown)(...callback)
          const client = await target.connect()
          return new Proxy(client, {
            get(inner, key, innerReceiver) {
              if (key !== 'query') return Reflect.get(inner, key, innerReceiver)
              return async (...args: unknown[]) => {
                const result = await (inner.query as (...a: unknown[]) => Promise<unknown>).apply(inner, args)
                if (args[0] === 'COMMIT' && !frozen) {
                  frozen = true
                  await new Promise((resolve) => setTimeout(resolve, 400))
                }
                return result
              }
            },
          })
        }
      },
    })
    const frozenDeps: Deps = { ...deps, pool }
    const ctx = {
      pool,
      log: deps.log,
      shared: h.config.shared,
      config: h.config.execute,
      endpoints: googleEndpoints(h.config.shared.testGoogleBaseUrl),
    }
    await runCall(ctx, frozenDeps, 'alice', call.id, 300)
    expect(frozen).toBe(true)
    expect(toolCalls()).toBe(0)
    expect(h.fake.sentMail).toHaveLength(0)
    expect((await read(call.id)).error).toBe('not_dispatched')
  })

  test('an unclear answer of the tool server leaves the call unknown, and no run sends it again', async () => {
    h.fake.switches.toolCall = 'status_500'
    const { call } = await approved()
    await h.executor.run('alice', call.id)
    expect((await read(call.id)).status).toBe('unknown')
    h.fake.switches.toolCall = 'normal'
    await h.executor.run('alice', call.id)
    expect(toolCalls()).toBe(1)
    expect(h.fake.sentMail).toHaveLength(0)
  })
})

describe('a change that commits just before the dispatch mark', () => {
  /**
   * A pool for the call store whose second transaction (the claim is the
   * first, the dispatch mark the second) first waits for `change` to commit:
   * after the run's own checks and before its mark.
   */
  function poolWithChangeBeforeMark(change: () => Promise<void>) {
    let transactions = 0
    let changed = false
    const pool = new Proxy(h.db.pool, {
      get(target, name) {
        if (name !== 'connect') return Reflect.get(target, name, target)
        // pool.query calls connect with a callback; only tx() calls it without.
        return async (...callback: unknown[]) => {
          if (callback.length > 0) return (target.connect as (...a: unknown[]) => unknown)(...callback)
          transactions += 1
          if (transactions === 2) {
            await change()
            changed = true
          }
          return target.connect()
        }
      },
    })
    return { pool, changed: () => changed }
  }

  /** A connection of its own, signed in and granted, with an approved call on it. */
  async function approvedOnOwnConnection() {
    const own = await h.createConnection()
    await h.connect(own)
    await grant(h.db.pool, 'alice', agentId, own)
    const made = await createCall(deps, { profile: 'alice', agentId, connectionId: own, tool: 'send_message', arguments: h.mailArgs() })
    if (!made.ok) throw new Error(`not created: ${made.reason}`)
    const result = await approveCall(deps, 'alice', made.call.id, made.call.bindingHash.toString('hex'))
    if (!result.ok) throw new Error(`not approved: ${result.reason}`)
    h.fake.requests.length = 0
    return { own, call: result.call }
  }

  const deleteConnection = async (id: string) => {
    // As the owner's API deletes one: the tokens first, then the row.
    await h.executor.forget('alice', id)
    await tx(h.db.pool, async (client) => {
      await bumpPolicyVersion(client, 'alice')
      await client.query(`DELETE FROM connections WHERE id = $1 AND profile = 'alice'`, [id])
    })
  }

  test.each([
    ['a new sign-in', async (id: string) => h.connect(id)],
    ['a delete of the connection', deleteConnection],
    ['a forget of its tokens', async (id: string) => h.executor.forget('alice', id)],
    [
      'a changed tool definition, stored by another fetch',
      async (id: string) => {
        h.fake.switches.toolRevision = 3
        await h.executor.refreshTools('alice', id)
      },
    ],
  ] as const)('%s: nothing is sent, and the call is failed', async (_name, change) => {
    const { own, call } = await approvedOnOwnConnection()
    const held = poolWithChangeBeforeMark(() => change(own))
    const ctx = {
      pool: h.db.pool,
      log: deps.log,
      shared: h.config.shared,
      config: h.config.execute,
      endpoints: googleEndpoints(h.config.shared.testGoogleBaseUrl),
    }
    await runCall(ctx, { ...deps, pool: held.pool }, 'alice', call.id)

    expect(held.changed()).toBe(true)
    expect(toolCalls()).toBe(0)
    expect(h.fake.sentMail).toHaveLength(0)
    const row = await h.db.pool.query('SELECT status, error, dispatched_at FROM calls WHERE id = $1', [call.id])
    expect(row.rows[0]).toEqual({ status: 'failed', error: 'not_dispatched', dispatched_at: null })
  })
})

describe('when the tool server cannot be reached', () => {
  test('the tool list cannot be fetched, so the call fails and nothing is sent', async () => {
    const own = await startHarness()
    try {
      const ownDeps: Deps = { config: own.config.shared, pool: own.db.pool, log: createLogger(() => {}) }
      const connection = await own.createConnection()
      await own.connect(connection)
      const agent = await makeAgent(own.db.pool, 'alice', 'runner')
      await grant(own.db.pool, 'alice', agent, connection)
      const made = await createCall(ownDeps, { profile: 'alice', agentId: agent, connectionId: connection, tool: 'send_message', arguments: own.mailArgs() })
      if (!made.ok) throw new Error('not created')
      await approveCall(ownDeps, 'alice', made.call.id, made.call.bindingHash.toString('hex'))

      await own.fake.stop()
      await own.executor.run('alice', made.call.id)
      const after = (await getCall(ownDeps, 'alice', made.call.id))!
      expect(after.status).toBe('failed')
      expect(after.error).toBe('tool_list_unavailable')
    } finally {
      await own.db.drop()
    }
  })
})
