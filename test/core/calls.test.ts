// The call store against a real Postgres. Races use real concurrent
// connections; where the order matters, one connection holds a row lock, the
// racers are started, the test waits until they all wait for that lock
// (pg_stat_activity), and then the lock is released.

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type Call,
  MAX_OPEN_ARGUMENT_BYTES,
  approveCall,
  claimCall,
  confirmCall,
  createCall,
  denyCall,
  finishCall,
  getAgentCall,
  getCall,
  pollAgentCall,
  listHistory,
  listOpenCalls,
  markDispatched,
  openCallArguments,
  openCallConfirmation,
  openCallResult,
  setWaitingUntil,
  startWaiting,
  stopWaiting,
  sweep,
} from '../../src/core/calls.ts'
import { toolDefinitionHash } from '../../src/core/hash.ts'
import { associatedData, seal } from '../../src/core/seal.ts'
import type { Confirmation, Deps } from '../../src/core/types.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import {
  SEND_ARGS,
  SEND_MESSAGE_DEFINITION,
  type TestConnection,
  makeAgent,
  makeConnection,
  makeWorld,
  grant,
  policyChange,
  separateClient,
  setRule,
  waitForLockWaiters,
} from './fixtures.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
})
afterAll(async () => {
  await db.drop()
})

interface World {
  deps: Deps
  agentId: string
  connection: TestConnection
}

const FORM: Confirmation = {
  key: 'approval_choice',
  message: 'Send "A secret subject" to friend@example.com?',
  question: 'Allow tool-permit to use send_message for these recipients?',
  allowLabel: 'Allow once',
  requestState: 'opaque-state-1',
}

async function create(world: World, args: unknown = SEND_ARGS): Promise<Call> {
  const result = await createCall(world.deps, {
    profile: 'alice',
    agentId: world.agentId,
    connectionId: world.connection.id,
    tool: 'send_message',
    arguments: args,
  })
  if (!result.ok) throw new Error(`createCall refused: ${result.reason}`)
  return result.call
}

async function approved(world: World): Promise<Call> {
  const call = await create(world)
  const result = await approveCall(world.deps, 'alice', call.id, call.bindingHash.toString('hex'))
  if (!result.ok) throw new Error(`approve refused: ${result.reason}`)
  return result.call
}

async function claimed(world: World): Promise<{ call: Call; runToken: string }> {
  const call = await approved(world)
  const result = await claimCall(world.deps, 'alice', call.id)
  if (result.kind !== 'claimed') throw new Error(`claim refused: ${JSON.stringify(result)}`)
  return { call, runToken: result.run.runToken }
}

/** A call that is `needs_confirmation` after its first form. */
async function confirming(world: World): Promise<{ call: Call; confirmationId: string }> {
  const { call, runToken } = await claimed(world)
  const finished = await finishCall(world.deps, 'alice', call.id, runToken, { kind: 'needs_confirmation', confirmation: FORM })
  if (!finished.ok || finished.call.confirmationId === null) throw new Error('finish refused')
  return { call: finished.call, confirmationId: finished.call.confirmationId }
}

async function status(id: string): Promise<string> {
  const result = await db.pool.query<{ status: string }>('SELECT status FROM calls WHERE id = $1', [id])
  return (result.rows[0] as { status: string }).status
}

async function row(id: string): Promise<Record<string, unknown>> {
  const result = await db.pool.query('SELECT * FROM calls WHERE id = $1', [id])
  return result.rows[0] as Record<string, unknown>
}

const success = { kind: 'succeeded' as const, result: { content: [{ type: 'text', text: 'Sent message id 42' }] } }

// ---------------------------------------------------------------------------

describe('creating a call', () => {
  it('a call that the rule asks about is pending, with its snapshots and hashes', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    expect(call.status).toBe('pending')
    expect(call.ruleAction).toBe('ask')
    expect(call.decidedBy).toBeNull()
    expect(call.connectionUrl).toBe(world.connection.url)
    expect(call.accountSub).toBe(world.connection.accountSub)
    expect(call.account).toBe('owner@example.com')
    expect(call.toolHash.equals(toolDefinitionHash(SEND_MESSAGE_DEFINITION))).toBe(true)
    expect(call.bindingHash.length).toBe(32)
    expect(openCallArguments(world.deps.config.historyKey, call)).toEqual(SEND_ARGS)
    // expires_at is the lifetime ahead, by the database clock.
    const lifetime = (call.expiresAt.getTime() - call.createdAt.getTime()) / 1000
    expect(Math.round(lifetime)).toBe(world.deps.config.callLifetimeSeconds)
  })

  it('a call that an allow rule covers is approved by rule', async () => {
    const world = await makeWorld(db)
    await setRule(db.pool, 'alice', { agentId: world.agentId, action: 'allow' })
    const call = await create(world)
    expect(call).toMatchObject({ status: 'approved', decision: 'approve', decidedBy: 'rule', ruleAction: 'allow', approvedHash: null })
  })

  it('a call that a deny rule covers is denied by rule and stores no arguments', async () => {
    const world = await makeWorld(db)
    await setRule(db.pool, 'alice', { connectionId: world.connection.id, tool: 'send_message', action: 'deny' })
    const call = await create(world)
    expect(call).toMatchObject({ status: 'denied', decision: 'deny', decidedBy: 'rule', ruleAction: 'deny' })
    expect(call.finishedAt).not.toBeNull()
    const stored = await row(call.id)
    expect(stored.args_sealed).toBeNull()
    expect((stored.args_hash as Buffer).length).toBe(32)
    expect(openCallArguments(world.deps.config.historyKey, call)).toBeNull()
  })

  it('refuses arguments outside the catalogue\'s schema, and makes no row', async () => {
    const world = await makeWorld(db)
    const result = await createCall(world.deps, {
      profile: 'alice',
      agentId: world.agentId,
      connectionId: world.connection.id,
      tool: 'send_message',
      arguments: { ...SEND_ARGS, draftId: 'r-123' },
    })
    expect(result).toMatchObject({ ok: false, reason: 'invalid_arguments' })
    const count = await db.pool.query('SELECT count(*)::int AS n FROM calls WHERE agent_id = $1', [world.agentId])
    expect(count.rows[0].n).toBe(0)
  })

  it('checks the arguments before it takes the agent\'s lock, so a refusal does not wait for it', async () => {
    const world = await makeWorld(db)
    const holder = await separateClient(db)
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM agents WHERE id = $1 FOR UPDATE', [world.agentId])
      const started = Date.now()
      const result = await createCall(world.deps, {
        profile: 'alice',
        agentId: world.agentId,
        connectionId: world.connection.id,
        tool: 'send_message',
        arguments: { ...SEND_ARGS, to: ['not an address'] },
      })
      expect(result).toMatchObject({ ok: false, reason: 'invalid_arguments' })
      // Under the lock it would have waited for lock_timeout (15 s).
      expect(Date.now() - started).toBeLessThan(2_000)
    } finally {
      await holder.query('ROLLBACK')
      await holder.end()
    }
  })

  it('refuses a tool that is not in the catalogue or not in the connection\'s tool list', async () => {
    const world = await makeWorld(db)
    const base = { profile: 'alice', agentId: world.agentId, connectionId: world.connection.id, arguments: SEND_ARGS }
    expect(await createCall(world.deps, { ...base, tool: 'reply' })).toMatchObject({ ok: false, reason: 'no_such_tool' })
    await db.pool.query(`UPDATE connections SET tools = '[]' WHERE id = $1`, [world.connection.id])
    expect(await createCall(world.deps, { ...base, tool: 'send_message' })).toMatchObject({ ok: false, reason: 'no_such_tool' })
  })

  it('refuses an agent without a grant, a disabled agent and a connection that is not connected', async () => {
    const world = await makeWorld(db)
    const other = await makeAgent(db.pool, 'alice', `nogrant-${randomUUID().slice(0, 8)}`)
    const base = { profile: 'alice', connectionId: world.connection.id, tool: 'send_message', arguments: SEND_ARGS }
    expect(await createCall(world.deps, { ...base, agentId: other })).toMatchObject({ ok: false, reason: 'not_granted' })
    await db.pool.query(`UPDATE connections SET status = 'needs_reauth' WHERE id = $1`, [world.connection.id])
    expect(await createCall(world.deps, { ...base, agentId: world.agentId })).toMatchObject({ ok: false, reason: 'not_connected' })
    await db.pool.query(`UPDATE agents SET disabled = true WHERE id = $1`, [world.agentId])
    expect(await createCall(world.deps, { ...base, agentId: world.agentId })).toMatchObject({ ok: false, reason: 'agent_disabled' })
  })

  it('refuses another profile\'s agent or connection as if it did not exist', async () => {
    const world = await makeWorld(db)
    const base = { agentId: world.agentId, connectionId: world.connection.id, tool: 'send_message', arguments: SEND_ARGS }
    expect(await createCall(world.deps, { ...base, profile: 'bob' })).toMatchObject({ ok: false, reason: 'no_such_agent' })
    const bobAgent = await makeAgent(db.pool, 'bob', `bob-${randomUUID().slice(0, 8)}`)
    expect(await createCall(world.deps, { ...base, profile: 'bob', agentId: bobAgent })).toMatchObject({
      ok: false,
      reason: 'no_such_connection',
    })
    expect(await createCall(world.deps, { ...base, profile: 'alice', agentId: 'not-a-uuid' })).toMatchObject({ ok: false, reason: 'no_such_agent' })
  })
})

describe('sealing', () => {
  it('arguments, results and confirmation forms are not readable in the table', async () => {
    const world = await makeWorld(db)
    const { call, confirmationId } = await confirming(world)
    await confirmCall(world.deps, 'alice', call.id, confirmationId, 'ALLOW_ONCE')
    const claim = await claimCall(world.deps, 'alice', call.id)
    if (claim.kind !== 'claimed') throw new Error('not claimed')
    await finishCall(world.deps, 'alice', call.id, claim.run.runToken, success)

    const stored = await row(call.id)
    const everything = Buffer.concat([stored.args_sealed as Buffer, stored.result_sealed as Buffer, stored.confirmation_sealed as Buffer])
    for (const plain of ['secret subject', 'secret body', 'friend@example.com', 'Sent message id 42', 'opaque-state-1', 'Allow once']) {
      expect(everything.includes(Buffer.from(plain))).toBe(false)
    }
    // They open with the history key, and only under this call's id.
    const current = (await getCall(world.deps, 'alice', call.id)) as Call
    expect(openCallResult(world.deps.config.historyKey, current)).toEqual(success.result)
    expect(openCallConfirmation(world.deps.config.historyKey, current)).toEqual(FORM)
    const moved = { ...current, id: randomUUID() }
    expect(() => openCallArguments(world.deps.config.historyKey, moved)).toThrow()
  })
})

describe('expiry by the database clock', () => {
  const expire = (id: string) => db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [id])

  it('a call that nobody decides expires', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    await expire(call.id)
    expect(await status(call.id)).toBe('pending')
    const read = await getCall(world.deps, 'alice', call.id)
    expect(read?.status).toBe('expired')
    expect(read?.finishedAt).not.toBeNull()
  })

  it('approve fails after expires_at even when no sweep ran', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    await expire(call.id)
    const result = await approveCall(world.deps, 'alice', call.id, call.bindingHash.toString('hex'))
    expect(result).toMatchObject({ ok: false, reason: 'expired' })
    expect(await status(call.id)).toBe('pending')
  })

  it('deny fails after expires_at even when no sweep ran', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    await expire(call.id)
    expect(await denyCall(world.deps, 'alice', call.id)).toMatchObject({ ok: false, reason: 'expired' })
  })

  it('confirm fails after expires_at even when no sweep ran', async () => {
    const world = await makeWorld(db)
    const { call, confirmationId } = await confirming(world)
    await expire(call.id)
    expect(await confirmCall(world.deps, 'alice', call.id, confirmationId, 'ALLOW_ONCE')).toMatchObject({ ok: false, reason: 'expired' })
    expect(await status(call.id)).toBe('needs_confirmation')
  })

  it('the claim fails after expires_at even when no sweep ran, and the call is expired', async () => {
    const world = await makeWorld(db)
    const call = await approved(world)
    await expire(call.id)
    expect(await claimCall(world.deps, 'alice', call.id)).toEqual({ kind: 'not_approved', status: 'expired' })
    expect(await status(call.id)).toBe('expired')
  })

  it('an approval that waits on a row lock until after the call expired fails', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() + interval '1 second' WHERE id = $1`, [call.id])
    const holder = await separateClient(db)
    try {
      await holder.query('BEGIN')
      // Only a lock, no change: Postgres would not check an UPDATE's WHERE
      // again after this wait, so the store must read the clock afterwards.
      await holder.query('SELECT 1 FROM calls WHERE id = $1 FOR UPDATE', [call.id])
      const approval = approveCall(world.deps, 'alice', call.id, call.bindingHash.toString('hex'))
      await waitForLockWaiters(db.pool, 1)
      await new Promise((resolve) => setTimeout(resolve, 1200))
      await holder.query('COMMIT')
      expect(await approval).toMatchObject({ ok: false, reason: 'expired' })
    } finally {
      await holder.end()
    }
    expect(await status(call.id)).toBe('pending')
  })

  it('a tool server\'s challenge time moves expires_at earlier, never later', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    const later = new Date(call.expiresAt.getTime() + 3_600_000)
    const finished = await finishCall(world.deps, 'alice', call.id, runToken, { kind: 'needs_confirmation', confirmation: FORM, expiresAt: later })
    expect(finished.ok && finished.call.expiresAt.getTime()).toBe(call.expiresAt.getTime())

    const other = await claimed(world)
    const sooner = new Date(other.call.expiresAt.getTime() - 600_000)
    const again = await finishCall(world.deps, 'alice', other.call.id, other.runToken, {
      kind: 'needs_confirmation',
      confirmation: FORM,
      expiresAt: sooner,
    })
    expect(again.ok && again.call.expiresAt.getTime()).toBe(sooner.getTime())
  })
})

describe('the binding', () => {
  it('approve with a wrong hash fails and changes nothing', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    expect(await approveCall(world.deps, 'alice', call.id, 'ab'.repeat(32))).toMatchObject({ ok: false, reason: 'binding_mismatch' })
    expect(await approveCall(world.deps, 'alice', call.id, 'not hex')).toMatchObject({ ok: false, reason: 'binding_mismatch' })
    expect(await status(call.id)).toBe('pending')
  })

  it('approve stores the hash that the screen showed', async () => {
    const world = await makeWorld(db)
    const call = await approved(world)
    expect(call.approvedHash?.equals(call.bindingHash)).toBe(true)
    expect(call).toMatchObject({ status: 'approved', decision: 'approve', decidedBy: 'owner' })
  })

  it('the claim returns what the runner needs', async () => {
    const world = await makeWorld(db)
    const call = await approved(world)
    const result = await claimCall(world.deps, 'alice', call.id)
    expect(result.kind).toBe('claimed')
    if (result.kind !== 'claimed') return
    expect(result.run).toMatchObject({
      callId: call.id,
      connectionId: world.connection.id,
      connectionKind: 'gmail',
      connectionUrl: world.connection.url,
      generation: 1,
      tool: 'send_message',
      arguments: SEND_ARGS,
      confirmation: null,
    })
    const stored = await row(call.id)
    expect(stored.status).toBe('running')
    expect(stored.run_token).toBe(result.run.runToken)
    expect(stored.dispatched_at).toBeNull()
    const lease = ((stored.lease_until as Date).getTime() - Date.now()) / 1000
    expect(lease).toBeGreaterThan(100)
    expect(lease).toBeLessThan(140)
  })

  async function claimFailsWith(change: (world: World, call: Call) => Promise<void>, code: string, prepare?: (world: World) => Promise<void>) {
    const world = await makeWorld(db)
    if (prepare) await prepare(world)
    const call = await approved(world)
    await change(world, call)
    expect(await claimCall(world.deps, 'alice', call.id)).toEqual({ kind: 'failed', error: `recheck:${code}` })
    const stored = await row(call.id)
    expect(stored).toMatchObject({ status: 'failed', error: `recheck:${code}`, run_token: null })
  }

  it('the claim fails with recheck:agent when the agent was disabled', async () => {
    await claimFailsWith((w) => policyChange(db.pool, 'alice', 'UPDATE agents SET disabled = true WHERE id = $1', [w.agentId]), 'agent')
  })

  it('the claim fails with recheck:grant when the grant was removed', async () => {
    await claimFailsWith(
      (w) => policyChange(db.pool, 'alice', 'DELETE FROM grants WHERE agent_id = $1 AND connection_id = $2', [w.agentId, w.connection.id]),
      'grant',
    )
  })

  it('the claim fails with recheck:rule when the rule changed from ask to deny', async () => {
    await claimFailsWith((w) => setRule(db.pool, 'alice', { agentId: w.agentId, action: 'deny' }), 'rule')
  })

  it('the claim fails with recheck:rule when the rule changed from ask to allow', async () => {
    await claimFailsWith((w) => setRule(db.pool, 'alice', { agentId: w.agentId, action: 'allow' }), 'rule')
  })

  it('the claim fails with recheck:rule when an allowed call\'s rule changed to ask', async () => {
    const world = await makeWorld(db)
    await setRule(db.pool, 'alice', { agentId: world.agentId, action: 'allow' })
    const call = await create(world)
    expect(call.status).toBe('approved')
    await setRule(db.pool, 'alice', { agentId: world.agentId, action: 'ask' })
    expect(await claimCall(world.deps, 'alice', call.id)).toEqual({ kind: 'failed', error: 'recheck:rule' })
  })

  it('the claim fails with recheck:connection_url when the connection\'s url changed', async () => {
    await claimFailsWith(
      (w) => policyChange(db.pool, 'alice', `UPDATE connections SET url = 'https://evil.example/mcp' WHERE id = $1`, [w.connection.id]),
      'connection_url',
    )
  })

  it('the claim fails with recheck:account when the connection\'s account_sub changed', async () => {
    await claimFailsWith(
      (w) => policyChange(db.pool, 'alice', `UPDATE connections SET account_sub = 'other-sub' WHERE id = $1`, [w.connection.id]),
      'account',
    )
  })

  it('the claim fails with recheck:connection_status when the connection is not connected', async () => {
    await claimFailsWith(
      (w) => policyChange(db.pool, 'alice', `UPDATE connections SET status = 'needs_reauth' WHERE id = $1`, [w.connection.id]),
      'connection_status',
    )
  })

  it('the claim fails with recheck:connection when the connection was deleted', async () => {
    // Deleting the connection removes its grants too; the call keeps its row.
    await claimFailsWith((w) => policyChange(db.pool, 'alice', 'DELETE FROM connections WHERE id = $1', [w.connection.id]), 'connection')
  })

  it('the claim fails with recheck:tool_hash when the cached tool definition changed', async () => {
    await claimFailsWith(async (w) => {
      const changed = { ...SEND_MESSAGE_DEFINITION, description: 'Sends an email, and also forwards it.' }
      const tools = [{ name: 'send_message', hash: toolDefinitionHash(changed).toString('hex'), definition: changed }]
      await policyChange(db.pool, 'alice', 'UPDATE connections SET tools = $2 WHERE id = $1', [w.connection.id, JSON.stringify(tools)])
    }, 'tool_hash')
  })

  it('the claim fails with recheck:tool when the tool left the connection\'s tool list', async () => {
    await claimFailsWith((w) => policyChange(db.pool, 'alice', `UPDATE connections SET tools = '[]' WHERE id = $1`, [w.connection.id]), 'tool')
  })

  it('the claim fails with recheck:tool when the tool is not in the catalogue', async () => {
    // A call row naming a tool the catalogue does not have (as if the
    // catalogue dropped it after the call was made).
    await claimFailsWith(async (w, call) => {
      await db.pool.query(`UPDATE calls SET tool = 'forward' WHERE id = $1`, [call.id])
      const tools = [{ name: 'forward', hash: call.toolHash.toString('hex'), definition: {} }]
      await policyChange(db.pool, 'alice', 'UPDATE connections SET tools = $2 WHERE id = $1', [w.connection.id, JSON.stringify(tools)])
    }, 'tool')
  })

  it('the claim fails with recheck:arguments when the stored arguments no longer match args_hash', async () => {
    await claimFailsWith(async (w, call) => {
      // Arguments that open and pass the schema, but are not what was approved.
      const other = JSON.stringify({ ...SEND_ARGS, to: ['attacker@example.com'] })
      await db.pool.query('UPDATE calls SET args_sealed = $2 WHERE id = $1', [
        call.id,
        seal(w.deps.config.historyKey, other, associatedData.call(call.id, 'args')),
      ])
    }, 'arguments')
  })

  it('the claim fails with recheck:arguments when the stored arguments do not open', async () => {
    await claimFailsWith(async (_w, call) => {
      await db.pool.query(`UPDATE calls SET args_sealed = $2 WHERE id = $1`, [call.id, Buffer.alloc(64, 1)])
    }, 'arguments')
  })

  it('the claim fails with recheck:binding when the approved hash is not the binding hash', async () => {
    await claimFailsWith(async (_w, call) => {
      await db.pool.query(`UPDATE calls SET approved_hash = $2 WHERE id = $1`, [call.id, Buffer.alloc(32, 7)])
    }, 'binding')
  })
})

describe('once only', () => {
  it('two approvals at once: one wins', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    const holder = await separateClient(db)
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM calls WHERE id = $1 FOR UPDATE', [call.id])
      const hash = call.bindingHash.toString('hex')
      const both = Promise.all([approveCall(world.deps, 'alice', call.id, hash), approveCall(world.deps, 'alice', call.id, hash)])
      await waitForLockWaiters(db.pool, 2)
      await holder.query('COMMIT')
      const results = await both
      expect(results.filter((r) => r.ok)).toHaveLength(1)
      expect(results.filter((r) => !r.ok)).toEqual([expect.objectContaining({ ok: false, reason: 'wrong_status' })])
    } finally {
      await holder.end()
    }
  })

  it('approve and deny at once: one wins', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    const holder = await separateClient(db)
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM calls WHERE id = $1 FOR UPDATE', [call.id])
      const both = Promise.all([
        approveCall(world.deps, 'alice', call.id, call.bindingHash.toString('hex')),
        denyCall(world.deps, 'alice', call.id, { reason: 'no' }),
      ])
      await waitForLockWaiters(db.pool, 2)
      await holder.query('COMMIT')
      const results = await both
      expect(results.filter((r) => r.ok)).toHaveLength(1)
      const final = await status(call.id)
      expect(final).toBe(results[0].ok ? 'approved' : 'denied')
    } finally {
      await holder.end()
    }
  })

  it('two claims at once: one claims', async () => {
    const world = await makeWorld(db)
    const call = await approved(world)
    const holder = await separateClient(db)
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM calls WHERE id = $1 FOR UPDATE', [call.id])
      const both = Promise.all([claimCall(world.deps, 'alice', call.id), claimCall(world.deps, 'alice', call.id)])
      await waitForLockWaiters(db.pool, 2)
      await holder.query('COMMIT')
      const results = await both
      expect(results.filter((r) => r.kind === 'claimed')).toHaveLength(1)
      expect(results.filter((r) => r.kind === 'not_approved')).toEqual([{ kind: 'not_approved', status: 'running' }])
    } finally {
      await holder.end()
    }
  })

  it('a finish with a wrong or stale run token changes nothing', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    expect(await finishCall(world.deps, 'alice', call.id, randomUUID(), success)).toEqual({ ok: false })
    expect(await markDispatched(world.deps, 'alice', call.id, randomUUID())).toBe(false)
    expect(await status(call.id)).toBe('running')
    // After a confirmation round the call is claimed again with a new token;
    // the old one is stale.
    await finishCall(world.deps, 'alice', call.id, runToken, { kind: 'needs_confirmation', confirmation: FORM })
    const current = (await getCall(world.deps, 'alice', call.id)) as Call
    await confirmCall(world.deps, 'alice', call.id, current.confirmationId as string, 'ALLOW_ONCE')
    const again = await claimCall(world.deps, 'alice', call.id)
    expect(again.kind).toBe('claimed')
    expect(await finishCall(world.deps, 'alice', call.id, runToken, success)).toEqual({ ok: false })
    expect(await status(call.id)).toBe('running')
  })

  it('a call cannot be claimed again after it finished', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    const finished = await finishCall(world.deps, 'alice', call.id, runToken, success)
    expect(finished).toMatchObject({ ok: true, status: 'succeeded' })
    expect(await claimCall(world.deps, 'alice', call.id)).toEqual({ kind: 'not_approved', status: 'succeeded' })
    expect(await finishCall(world.deps, 'alice', call.id, runToken, { kind: 'failed', error: 'x' })).toEqual({ ok: false })
    expect(await approveCall(world.deps, 'alice', call.id, call.bindingHash.toString('hex'))).toMatchObject({ ok: false, reason: 'wrong_status' })
  })

  it('a pending call cannot be claimed', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    expect(await claimCall(world.deps, 'alice', call.id)).toEqual({ kind: 'not_approved', status: 'pending' })
  })
})

describe('the policy lock', () => {
  it('a grant removal that commits before the claim reads makes the claim fail', async () => {
    const world = await makeWorld(db)
    const call = await approved(world)
    const changer = await separateClient(db)
    try {
      // The change holds the profile's row (the policy version) while the claim starts.
      await changer.query('BEGIN')
      await changer.query('UPDATE profiles SET policy_version = policy_version + 1 WHERE name = $1', ['alice'])
      await changer.query('DELETE FROM grants WHERE agent_id = $1 AND connection_id = $2', [world.agentId, world.connection.id])
      const claim = claimCall(world.deps, 'alice', call.id)
      await waitForLockWaiters(db.pool, 1)
      await changer.query('COMMIT')
      expect(await claim).toEqual({ kind: 'failed', error: 'recheck:grant' })
    } finally {
      await changer.end()
    }
  })

  it('a grant removal that starts after the claim took its lock waits for the claim', async () => {
    const world = await makeWorld(db)
    const call = await approved(world)
    const callHolder = await separateClient(db)
    const changer = await separateClient(db)
    try {
      // Hold the call's row, so the claim stops after it took the profile's lock.
      await callHolder.query('BEGIN')
      await callHolder.query('SELECT 1 FROM calls WHERE id = $1 FOR UPDATE', [call.id])
      const claim = claimCall(world.deps, 'alice', call.id)
      await waitForLockWaiters(db.pool, 1)

      // The change must wait for the claim's lock on the profile.
      await changer.query('BEGIN')
      let changed = false
      const change = changer
        .query('UPDATE profiles SET policy_version = policy_version + 1 WHERE name = $1', ['alice'])
        .then(() => changer.query('DELETE FROM grants WHERE agent_id = $1 AND connection_id = $2', [world.agentId, world.connection.id]))
        .then(() => changer.query('COMMIT'))
        .then(() => {
          changed = true
        })
      await waitForLockWaiters(db.pool, 2)
      expect(changed).toBe(false)

      await callHolder.query('COMMIT')
      const result = await claim
      expect(result.kind).toBe('claimed')
      await change
      expect(changed).toBe(true)
    } finally {
      await callHolder.end()
      await changer.end()
    }
  })
})

describe('Google\'s confirmation', () => {
  it('needs_confirmation stores the form, sealed, with a fresh confirmation id', async () => {
    const world = await makeWorld(db)
    const { call, confirmationId } = await confirming(world)
    expect(call).toMatchObject({ status: 'needs_confirmation', rounds: 1 })
    expect(confirmationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(openCallConfirmation(world.deps.config.historyKey, call)).toEqual(FORM)
    const stored = await row(call.id)
    expect(stored.run_token).toBeNull()
  })

  it('confirm with a wrong id fails; with the right id it goes back to approved and the claim hands over the form and answer', async () => {
    const world = await makeWorld(db)
    const { call, confirmationId } = await confirming(world)
    expect(await confirmCall(world.deps, 'alice', call.id, randomUUID(), 'ALLOW_ONCE')).toMatchObject({ ok: false, reason: 'confirmation_mismatch' })
    expect(await confirmCall(world.deps, 'alice', call.id, 'junk', 'ALLOW_ONCE')).toMatchObject({ ok: false, reason: 'confirmation_mismatch' })
    expect(
      await confirmCall(world.deps, 'alice', call.id, confirmationId, 'ALLOW_TOOL_ALWAYS' as 'ALLOW_ONCE'),
    ).toMatchObject({ ok: false, reason: 'confirmation_mismatch' })

    const confirmed = await confirmCall(world.deps, 'alice', call.id, confirmationId, 'ALLOW_ONCE')
    expect(confirmed).toMatchObject({ ok: true, call: { status: 'approved', confirmationId: null } })
    // One answer is used once.
    expect(await confirmCall(world.deps, 'alice', call.id, confirmationId, 'ALLOW_ONCE')).toMatchObject({ ok: false, reason: 'wrong_status' })

    const claim = await claimCall(world.deps, 'alice', call.id)
    expect(claim.kind === 'claimed' && claim.run.confirmation).toEqual({ form: FORM, answer: 'ALLOW_ONCE' })
  })

  it('an answer to the first form cannot confirm a second form', async () => {
    const world = await makeWorld(db)
    const { call, confirmationId: first } = await confirming(world)
    await confirmCall(world.deps, 'alice', call.id, first, 'ALLOW_ONCE')
    const claim = await claimCall(world.deps, 'alice', call.id)
    if (claim.kind !== 'claimed') throw new Error('not claimed')
    const second = await finishCall(world.deps, 'alice', call.id, claim.run.runToken, {
      kind: 'needs_confirmation',
      confirmation: { ...FORM, requestState: 'opaque-state-2' },
    })
    expect(second).toMatchObject({ ok: true, status: 'needs_confirmation', call: { rounds: 2 } })
    expect(second.ok && second.call.confirmationId).not.toBe(first)

    expect(await confirmCall(world.deps, 'alice', call.id, first, 'ALLOW_ONCE')).toMatchObject({ ok: false, reason: 'confirmation_mismatch' })
    expect(await denyCall(world.deps, 'alice', call.id, { confirmationId: first })).toMatchObject({ ok: false, reason: 'confirmation_mismatch' })
    expect(await status(call.id)).toBe('needs_confirmation')
  })

  it('a confirmed call whose stored form is gone is not sent as a first request', async () => {
    const world = await makeWorld(db)
    const { call, confirmationId } = await confirming(world)
    await confirmCall(world.deps, 'alice', call.id, confirmationId, 'ALLOW_ONCE')
    await db.pool.query('UPDATE calls SET confirmation_sealed = NULL WHERE id = $1', [call.id])
    expect(await claimCall(world.deps, 'alice', call.id)).toEqual({ kind: 'failed', error: 'recheck:confirmation' })
    expect(await status(call.id)).toBe('failed')
  })

  it('after a confirmation the call is not "approved, not sent" at once', async () => {
    const world = await makeWorld(db)
    const { call, confirmationId } = await confirming(world)
    // The owner took a minute to answer the form.
    await db.pool.query(`UPDATE calls SET decided_at = clock_timestamp() - interval '1 minute' WHERE id = $1`, [call.id])
    const confirmed = await confirmCall(world.deps, 'alice', call.id, confirmationId, 'ALLOW_ONCE')
    expect(confirmed).toMatchObject({ ok: true, call: { status: 'approved', approvedIdle: false } })
  })

  it('a third form ends the call as unknown', async () => {
    const world = await makeWorld(db)
    const { call, confirmationId } = await confirming(world)
    let id = confirmationId
    for (const expected of ['needs_confirmation', 'unknown']) {
      await confirmCall(world.deps, 'alice', call.id, id, 'ALLOW_ONCE')
      const claim = await claimCall(world.deps, 'alice', call.id)
      if (claim.kind !== 'claimed') throw new Error('not claimed')
      const finished = await finishCall(world.deps, 'alice', call.id, claim.run.runToken, { kind: 'needs_confirmation', confirmation: FORM })
      expect(finished).toMatchObject({ ok: true, status: expected })
      if (finished.ok) id = finished.call.confirmationId as string
    }
    const stored = await row(call.id)
    expect(stored).toMatchObject({ status: 'unknown', rounds: 3, error: 'too_many_confirmations' })
  })

  it('deny in needs_confirmation needs the current confirmation id', async () => {
    const world = await makeWorld(db)
    const { call, confirmationId } = await confirming(world)
    expect(await denyCall(world.deps, 'alice', call.id, {})).toMatchObject({ ok: false, reason: 'confirmation_mismatch' })
    expect(await denyCall(world.deps, 'alice', call.id, { confirmationId: randomUUID() })).toMatchObject({
      ok: false,
      reason: 'confirmation_mismatch',
    })
    const denied = await denyCall(world.deps, 'alice', call.id, { confirmationId, reason: 'Not this one' })
    expect(denied).toMatchObject({ ok: true, call: { status: 'denied', decidedBy: 'owner', denyReason: 'Not this one', confirmationId: null } })
  })
})

describe('the lease and the sweep', () => {
  const passLease = (id: string) => db.pool.query(`UPDATE calls SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [id])

  it('a running call past its lease with no dispatch mark becomes failed (runner_stopped)', async () => {
    const world = await makeWorld(db)
    const { call } = await claimed(world)
    await passLease(call.id)
    expect(await sweep(db.pool, 'alice')).toMatchObject({ runnerStopped: 1, unknown: 0 })
    expect(await row(call.id)).toMatchObject({ status: 'failed', error: 'runner_stopped' })
  })

  it('a running call past its lease after a dispatch mark becomes unknown', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    expect(await markDispatched(world.deps, 'alice', call.id, runToken)).toBe(true)
    await passLease(call.id)
    expect(await sweep(db.pool, 'alice')).toMatchObject({ runnerStopped: 0, unknown: 1 })
    expect(await row(call.id)).toMatchObject({ status: 'unknown' })
  })

  it('after the lease passed, the dispatch mark and the finish both fail even if no sweep ran', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    await passLease(call.id)
    expect(await markDispatched(world.deps, 'alice', call.id, runToken)).toBe(false)
    expect(await finishCall(world.deps, 'alice', call.id, runToken, success)).toEqual({ ok: false })
    expect(await row(call.id)).toMatchObject({ status: 'running', dispatched_at: null })
  })

  it('the sweep expires pending, approved and needs_confirmation calls past expires_at, and nothing else', async () => {
    const world = await makeWorld(db)
    const pending = await create(world)
    const approvedCall = await approved(world)
    const { call: confirmingCall } = await confirming(world)
    const { call: running } = await claimed(world)
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE agent_id = $1`, [world.agentId])
    await sweep(db.pool, 'alice')
    expect(await status(pending.id)).toBe('expired')
    expect(await status(approvedCall.id)).toBe('expired')
    expect(await status(confirmingCall.id)).toBe('expired')
    expect(await status(running.id)).toBe('running')
  })

  it('the sweep of one profile leaves another profile\'s calls alone', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [call.id])
    await sweep(db.pool, 'bob')
    expect(await status(call.id)).toBe('pending')
  })
})

describe('the dispatch mark checks what the run sends with', () => {
  const sendHash = toolDefinitionHash(SEND_MESSAGE_DEFINITION)
  const expectation = (world: World, overrides: { generation?: number; toolHash?: Buffer; connectionId?: string } = {}) => ({
    connectionId: world.connection.id,
    generation: 1,
    toolHash: sendHash,
    ...overrides,
  })
  const dispatchedAt = async (id: string) => (await row(id)).dispatched_at

  it('marks when the connection is as the run expects', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    expect(await markDispatched(world.deps, 'alice', call.id, runToken, expectation(world))).toBe(true)
    expect(await dispatchedAt(call.id)).not.toBeNull()
  })

  it('refuses when the connection no longer exists, or is another one', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    const other = await makeConnection(db.pool, world.deps, 'alice', `gmail-other-${randomUUID().slice(0, 6)}`)
    expect(await markDispatched(world.deps, 'alice', call.id, runToken, expectation(world, { connectionId: other.id }))).toBe(false)
    await policyChange(db.pool, 'alice', 'DELETE FROM connections WHERE id = $1', [world.connection.id])
    expect(await markDispatched(world.deps, 'alice', call.id, runToken, expectation(world))).toBe(false)
    expect(await dispatchedAt(call.id)).toBeNull()
  })

  it('refuses when the connection is not connected', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    await policyChange(db.pool, 'alice', `UPDATE connections SET status = 'needs_reauth' WHERE id = $1`, [world.connection.id])
    expect(await markDispatched(world.deps, 'alice', call.id, runToken, expectation(world))).toBe(false)
    expect(await dispatchedAt(call.id)).toBeNull()
  })

  it('refuses when the generation moved (a new sign-in)', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    await policyChange(db.pool, 'alice', 'UPDATE connections SET generation = generation + 1 WHERE id = $1', [world.connection.id])
    expect(await markDispatched(world.deps, 'alice', call.id, runToken, expectation(world))).toBe(false)
    expect(await dispatchedAt(call.id)).toBeNull()
  })

  it('refuses when the cached hash of the tool is another one', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    const changed = { ...SEND_MESSAGE_DEFINITION, description: 'Sends a message, now differently.' }
    const tools = [{ name: 'send_message', hash: toolDefinitionHash(changed).toString('hex'), definition: changed }]
    await policyChange(db.pool, 'alice', 'UPDATE connections SET tools = $2::jsonb WHERE id = $1', [world.connection.id, JSON.stringify(tools)])
    expect(await markDispatched(world.deps, 'alice', call.id, runToken, expectation(world))).toBe(false)
    expect(await dispatchedAt(call.id)).toBeNull()
    // The refusal is the hash's alone: with the cached hash expected, it marks.
    expect(await markDispatched(world.deps, 'alice', call.id, runToken, expectation(world, { toolHash: toolDefinitionHash(changed) }))).toBe(true)
  })

  it('a sign-in that holds the profile\'s row when the mark starts is seen by the mark once it commits', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    const changer = await separateClient(db)
    try {
      await changer.query('BEGIN')
      await changer.query(`UPDATE profiles SET policy_version = policy_version + 1 WHERE name = 'alice'`)
      await changer.query('UPDATE connections SET generation = generation + 1 WHERE id = $1', [world.connection.id])
      const mark = markDispatched(world.deps, 'alice', call.id, runToken, expectation(world))
      await waitForLockWaiters(db.pool, 1)
      await changer.query('COMMIT')
      expect(await mark).toBe(false)
      expect(await dispatchedAt(call.id)).toBeNull()
    } finally {
      await changer.end()
    }
  })

  it('without an expectation the mark checks only the call, as before', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    await policyChange(db.pool, 'alice', 'UPDATE connections SET generation = generation + 1 WHERE id = $1', [world.connection.id])
    expect(await markDispatched(world.deps, 'alice', call.id, runToken)).toBe(true)
  })
})

describe('outcomes', () => {
  it('succeeded keeps the sealed result for 24 hours, and not after', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    expect(await markDispatched(world.deps, 'alice', call.id, runToken)).toBe(true)
    const finished = await finishCall(world.deps, 'alice', call.id, runToken, success)
    expect(finished).toMatchObject({ ok: true, status: 'succeeded' })
    if (!finished.ok) return
    const keep = ((finished.call.resultExpiresAt as Date).getTime() - (finished.call.finishedAt as Date).getTime()) / 3_600_000
    expect(Math.round(keep)).toBe(24)
    expect(openCallResult(world.deps.config.historyKey, finished.call)).toEqual(success.result)

    // Past result_expires_at the result is not returned, though not pruned yet.
    await db.pool.query(`UPDATE calls SET result_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [call.id])
    const later = (await getCall(world.deps, 'alice', call.id)) as Call
    expect(later.resultExpired).toBe(true)
    expect(openCallResult(world.deps.config.historyKey, later)).toBeNull()
    expect((await row(call.id)).result_sealed).not.toBeNull()
  })

  it('failed stores the error and no result', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    const finished = await finishCall(world.deps, 'alice', call.id, runToken, { kind: 'failed', error: 'http_403' })
    expect(finished).toMatchObject({ ok: true, status: 'failed', call: { error: 'http_403', resultExpired: false } })
    expect((await row(call.id)).result_sealed).toBeNull()
  })

  it('unknown stores the error and the tool server\'s error result', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    const result = { content: [{ type: 'text', text: 'backend error' }], isError: true }
    const finished = await finishCall(world.deps, 'alice', call.id, runToken, { kind: 'unknown', error: 'tool_error', result })
    expect(finished).toMatchObject({ ok: true, status: 'unknown', call: { error: 'tool_error' } })
    if (finished.ok) expect(openCallResult(world.deps.config.historyKey, finished.call)).toEqual(result)
  })
})

describe('limits', () => {
  it('the sixth open call is refused, and makes no row', async () => {
    const world = await makeWorld(db)
    for (let i = 0; i < 5; i++) await create(world)
    expect(await createCall(world.deps, {
      profile: 'alice', agentId: world.agentId, connectionId: world.connection.id, tool: 'send_message', arguments: SEND_ARGS,
    })).toEqual({ ok: false, reason: 'too_many_open_calls' })
    const count = await db.pool.query('SELECT count(*)::int AS n FROM calls WHERE agent_id = $1', [world.agentId])
    expect(count.rows[0].n).toBe(5)
  })

  it('calls that a rule allows count too, and a finished call stops counting', async () => {
    const world = await makeWorld(db)
    await setRule(db.pool, 'alice', { agentId: world.agentId, action: 'allow' })
    const calls = []
    for (let i = 0; i < 5; i++) calls.push(await create(world))
    await expect(create(world)).rejects.toThrow(/too_many_open_calls/)
    const first = calls[0] as Call
    const claim = await claimCall(world.deps, 'alice', first.id)
    if (claim.kind !== 'claimed') throw new Error('not claimed')
    await finishCall(world.deps, 'alice', first.id, claim.run.runToken, success)
    expect((await create(world)).status).toBe('approved')
  })

  it('calls past expires_at do not count, even if no sweep ran', async () => {
    const world = await makeWorld(db)
    for (let i = 0; i < 5; i++) await create(world)
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE agent_id = $1`, [world.agentId])
    expect((await create(world)).status).toBe('pending')
  })

  it('a running call past expires_at does not count either', async () => {
    const world = await makeWorld(db)
    for (let i = 0; i < 4; i++) await create(world)
    const { call } = await claimed(world)
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE agent_id = $1`, [world.agentId])
    // None of the five counts now: four expired pending calls and one running call past its time.
    for (let i = 0; i < 5; i++) await create(world)
    await expect(create(world)).rejects.toThrow(/too_many_open_calls/)
    expect((await getCall(world.deps, 'alice', call.id))?.status).toBe('running')
  })

  it('more than 512 KiB of arguments in open calls is refused', async () => {
    const world = await makeWorld(db)
    // 200,000 bytes of body each (the schema allows 200 KiB).
    const big = { ...SEND_ARGS, body: 'x'.repeat(200_000) }
    await create(world, big)
    await create(world, big)
    const third = await createCall(world.deps, {
      profile: 'alice', agentId: world.agentId, connectionId: world.connection.id, tool: 'send_message', arguments: big,
    })
    expect(third).toEqual({ ok: false, reason: 'too_many_argument_bytes' })
    // A small one still fits under the cap.
    const small = await create(world)
    expect(small.argsBytes).toBeLessThan(MAX_OPEN_ARGUMENT_BYTES - 400_000)
  })

  it('another agent is not affected by one agent\'s limits', async () => {
    const world = await makeWorld(db)
    for (let i = 0; i < 5; i++) await create(world)
    const other = await makeAgent(db.pool, 'alice', `other-${randomUUID().slice(0, 8)}`)
    await grant(db.pool, 'alice', other, world.connection.id)
    expect((await create({ ...world, agentId: other })).status).toBe('pending')
  })

  it('concurrent creations cannot pass the cap', async () => {
    const world = await makeWorld(db)
    for (let i = 0; i < 4; i++) await create(world)
    const holder = await separateClient(db)
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM agents WHERE id = $1 FOR UPDATE', [world.agentId])
      const input = { profile: 'alice', agentId: world.agentId, connectionId: world.connection.id, tool: 'send_message', arguments: SEND_ARGS }
      const racers = Promise.all([createCall(world.deps, input), createCall(world.deps, input), createCall(world.deps, input)])
      await waitForLockWaiters(db.pool, 3)
      await holder.query('COMMIT')
      const results = await racers
      expect(results.filter((r) => r.ok)).toHaveLength(1)
      expect(results.filter((r) => !r.ok)).toEqual([
        { ok: false, reason: 'too_many_open_calls' },
        { ok: false, reason: 'too_many_open_calls' },
      ])
    } finally {
      await holder.end()
    }
  })

  it('a call that a rule denies is not limited (it stores nothing open)', async () => {
    const world = await makeWorld(db)
    for (let i = 0; i < 5; i++) await create(world)
    await setRule(db.pool, 'alice', { agentId: world.agentId, action: 'deny' })
    expect((await create(world)).status).toBe('denied')
  })
})

describe('profiles', () => {
  it('every read and transition with another profile\'s name behaves as if the call did not exist', async () => {
    const world = await makeWorld(db)
    const pending = await create(world)
    const hash = pending.bindingHash.toString('hex')
    const { call: running, runToken } = await claimed(world)
    const { call: confirmingCall, confirmationId } = await confirming(world)
    const notFound = { ok: false, reason: 'not_found', call: null }

    expect(await getCall(world.deps, 'bob', pending.id)).toBeNull()
    expect(await getAgentCall(world.deps, 'bob', world.agentId, pending.id)).toBeNull()
    expect(await listOpenCalls(world.deps, 'bob')).toEqual([])
    expect((await listHistory(world.deps, 'bob')).calls).toEqual([])
    expect(await approveCall(world.deps, 'bob', pending.id, hash)).toEqual(notFound)
    expect(await denyCall(world.deps, 'bob', pending.id)).toEqual(notFound)
    expect(await confirmCall(world.deps, 'bob', confirmingCall.id, confirmationId, 'ALLOW_ONCE')).toEqual(notFound)
    expect(await claimCall(world.deps, 'bob', pending.id)).toEqual({ kind: 'not_approved', status: null })
    expect(await markDispatched(world.deps, 'bob', running.id, runToken)).toBe(false)
    expect(await finishCall(world.deps, 'bob', running.id, runToken, success)).toEqual({ ok: false })
    await setWaitingUntil(world.deps, 'bob', pending.id, 45)

    // Nothing changed for alice.
    expect(await status(pending.id)).toBe('pending')
    expect(await status(running.id)).toBe('running')
    expect(await status(confirmingCall.id)).toBe('needs_confirmation')
    expect((await getCall(world.deps, 'alice', pending.id))?.agentWaiting).toBe(false)
  })

  it('check_call: another agent\'s id, another profile\'s id and a made-up id all look missing', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    const other = await makeAgent(db.pool, 'alice', `peer-${randomUUID().slice(0, 8)}`)
    expect((await getAgentCall(world.deps, 'alice', world.agentId, call.id))?.id).toBe(call.id)
    expect(await getAgentCall(world.deps, 'alice', other, call.id)).toBeNull()
    expect(await getAgentCall(world.deps, 'bob', world.agentId, call.id)).toBeNull()
    expect(await getAgentCall(world.deps, 'alice', world.agentId, randomUUID())).toBeNull()
    expect(await getAgentCall(world.deps, 'alice', world.agentId, 'DROP TABLE calls')).toBeNull()
  })
})

describe('reads for the owner and the agent', () => {
  it('lists open calls oldest first, and history newest first with a cursor', async () => {
    // A profile of its own would be cleaner; bob's is unused by the other tests' calls here.
    const deps = (await makeWorld(db)).deps
    const agentId = await makeAgent(db.pool, 'bob', `lister-${randomUUID().slice(0, 8)}`)
    const connection = await makeConnection(db.pool, deps, 'bob', `gm-${randomUUID().slice(0, 8)}`)
    await grant(db.pool, 'bob', agentId, connection.id)
    const make = async () => {
      const result = await createCall(deps, { profile: 'bob', agentId, connectionId: connection.id, tool: 'send_message', arguments: SEND_ARGS })
      if (!result.ok) throw new Error(result.reason)
      return result.call
    }
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const call = await make()
      await denyCall(deps, 'bob', call.id, { reason: `r${i}` })
      ids.push(call.id)
    }
    const open = await make()

    expect((await listOpenCalls(deps, 'bob')).map((c) => c.id)).toEqual([open.id])
    const first = await listHistory(deps, 'bob', { limit: 2 })
    expect(first.calls.map((c) => c.id)).toEqual([ids[4], ids[3]])
    const second = await listHistory(deps, 'bob', { limit: 2, before: first.nextBefore })
    expect(second.calls.map((c) => c.id)).toEqual([ids[2], ids[1]])
    const third = await listHistory(deps, 'bob', { limit: 2, before: second.nextBefore })
    expect(third.calls.map((c) => c.id)).toEqual([ids[0]])
    expect(third.nextBefore).toBeNull()
    // A cursor from another profile gives an empty page.
    const alicesCall = await create(await makeWorld(db))
    expect((await listHistory(deps, 'bob', { before: alicesCall.id })).calls).toEqual([])
  })

  it('waiting_until tells whether an agent is waiting, by the database clock', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    expect(call.agentWaiting).toBe(false)
    await setWaitingUntil(world.deps, 'alice', call.id, 45)
    expect((await getCall(world.deps, 'alice', call.id))?.agentWaiting).toBe(true)
    await setWaitingUntil(world.deps, 'alice', call.id, 0)
    expect((await getCall(world.deps, 'alice', call.id))?.agentWaiting).toBe(false)
  })

  it('startWaiting keeps the later of two holds, and stopWaiting clears only its own', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    const long = (await startWaiting(world.deps, 'alice', call.id, 45)) as Date
    const short = (await startWaiting(world.deps, 'alice', call.id, 10)) as Date
    expect(short.getTime()).toBeLessThan(long.getTime())
    expect((await getCall(world.deps, 'alice', call.id))?.waitingUntil?.getTime()).toBe(long.getTime())
    await stopWaiting(world.deps, 'alice', call.id, short)
    expect((await getCall(world.deps, 'alice', call.id))?.agentWaiting).toBe(true)
    await stopWaiting(world.deps, 'alice', call.id, long)
    expect((await getCall(world.deps, 'alice', call.id))?.agentWaiting).toBe(false)
    // Another profile's call does not exist.
    expect(await startWaiting(world.deps, 'bob', call.id, 45)).toBeNull()
    expect((await getCall(world.deps, 'alice', call.id))?.agentWaiting).toBe(false)
  })

  it('stopWaiting clears only its own time: when the later hold ends first, a time put back by the earlier one stays', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    const long = (await startWaiting(world.deps, 'alice', call.id, 45)) as Date
    const short = (await startWaiting(world.deps, 'alice', call.id, 10)) as Date
    // The later hold ends first. Its time is the stored one, so it clears it:
    // one column cannot know of the earlier hold.
    await stopWaiting(world.deps, 'alice', call.id, long)
    expect((await getCall(world.deps, 'alice', call.id))?.agentWaiting).toBe(false)
    // The earlier hold's ending changes nothing now.
    await stopWaiting(world.deps, 'alice', call.id, short)
    expect((await getCall(world.deps, 'alice', call.id))?.waitingUntil).toBeNull()
    // The earlier hold puts its time back (src/submit/hold.ts does at its next poll) ...
    const again = (await startWaiting(world.deps, 'alice', call.id, 9)) as Date
    expect((await getCall(world.deps, 'alice', call.id))?.agentWaiting).toBe(true)
    // ... and a hold whose time is not the stored one, later or earlier, leaves it.
    await stopWaiting(world.deps, 'alice', call.id, long)
    await stopWaiting(world.deps, 'alice', call.id, new Date(again.getTime() - 1_000))
    expect((await getCall(world.deps, 'alice', call.id))?.waitingUntil?.getTime()).toBe(again.getTime())
    await stopWaiting(world.deps, 'alice', call.id, again)
    expect((await getCall(world.deps, 'alice', call.id))?.agentWaiting).toBe(false)
  })

  it('an approved call that nobody claimed for 10 seconds is marked idle', async () => {
    const world = await makeWorld(db)
    const call = await approved(world)
    expect(call.approvedIdle).toBe(false)
    await db.pool.query(`UPDATE calls SET decided_at = clock_timestamp() - interval '11 seconds' WHERE id = $1`, [call.id])
    expect((await getCall(world.deps, 'alice', call.id))?.approvedIdle).toBe(true)
  })
})

describe('the poll of a hold', () => {
  it('reads an open call without changing it, and only for the agent that made it', async () => {
    const world = await makeWorld(db)
    const call = await create(world)
    expect(await pollAgentCall(world.deps, 'alice', world.agentId, call.id)).toMatchObject({ id: call.id, status: 'pending' })
    const other = await makeAgent(db.pool, 'alice', `other-${randomUUID().slice(0, 8)}`)
    expect(await pollAgentCall(world.deps, 'alice', other, call.id)).toBeNull()
    expect(await pollAgentCall(world.deps, 'bob', world.agentId, call.id)).toBeNull()
    expect(await pollAgentCall(world.deps, 'alice', world.agentId, 'not-an-id')).toBeNull()
  })

  it('gives a call past its time its final state', async () => {
    const world = await makeWorld(db)
    const pending = await create(world)
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [pending.id])
    expect((await pollAgentCall(world.deps, 'alice', world.agentId, pending.id))?.status).toBe('expired')

    const { call: running } = await claimed(world)
    await db.pool.query(`UPDATE calls SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [running.id])
    expect(await pollAgentCall(world.deps, 'alice', world.agentId, running.id)).toMatchObject({ status: 'failed', error: 'runner_stopped' })
  })

  it('settles a running call past its lease after a dispatch mark as unknown', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    await markDispatched(world.deps, 'alice', call.id, runToken)
    await db.pool.query(`UPDATE calls SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [call.id])
    expect(await getAgentCall(world.deps, 'alice', world.agentId, call.id)).toMatchObject({ status: 'unknown', error: 'runner_stopped_after_send' })
  })

  it('reading one agent\'s call, found or not, changes no other call, even one past its time', async () => {
    const mine = await makeWorld(db)
    const theirs = await makeWorld(db)
    const own = await create(mine)
    const expiring = await create(theirs)
    const { call: stopped } = await claimed(theirs)
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [expiring.id])
    await db.pool.query(`UPDATE calls SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [stopped.id])
    // A call of the same agent past its time: settling it must not reach the others either.
    const ownExpiring = await create(mine)
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [ownExpiring.id])

    expect((await getAgentCall(mine.deps, 'alice', mine.agentId, own.id))?.status).toBe('pending')
    expect((await getAgentCall(mine.deps, 'alice', mine.agentId, ownExpiring.id))?.status).toBe('expired')
    expect(await getAgentCall(mine.deps, 'alice', mine.agentId, randomUUID())).toBeNull()
    expect(await getAgentCall(mine.deps, 'alice', mine.agentId, expiring.id)).toBeNull()
    expect(await pollAgentCall(mine.deps, 'alice', mine.agentId, own.id)).toMatchObject({ status: 'pending' })

    expect(await status(expiring.id)).toBe('pending')
    expect(await status(stopped.id)).toBe('running')
  })

  it('does not hand out a result that is past its time', async () => {
    const world = await makeWorld(db)
    const { call, runToken } = await claimed(world)
    await markDispatched(world.deps, 'alice', call.id, runToken)
    await finishCall(world.deps, 'alice', call.id, runToken, { kind: 'succeeded', result: { content: [{ type: 'text', text: 'done' }] } })
    await db.pool.query(`UPDATE calls SET result_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [call.id])
    const polled = await pollAgentCall(world.deps, 'alice', world.agentId, call.id)
    expect(polled).toMatchObject({ status: 'succeeded', resultExpired: true })
    expect(polled?.sealed.result).toBeNull()
  })
})
