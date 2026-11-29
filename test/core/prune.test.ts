import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Call, approveCall, claimCall, confirmCall, createCall, finishCall, getCall, openCallResult } from '../../src/core/calls.ts'
import { prune } from '../../src/core/prune.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { SEND_ARGS, makeWorld } from './fixtures.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
})
afterAll(async () => {
  await db.drop()
})

const FORM = { key: 'approval_choice', message: 'm', question: 'q', allowLabel: 'Allow once', requestState: 's' }

/** A call that went through a confirmation and then succeeded: it has arguments, a form and a result. */
async function succeeded(): Promise<{ call: Call; world: Awaited<ReturnType<typeof makeWorld>> }> {
  const world = await makeWorld(db)
  const created = await createCall(world.deps, {
    profile: 'alice',
    agentId: world.agentId,
    connectionId: world.connection.id,
    tool: 'send_message',
    arguments: SEND_ARGS,
  })
  if (!created.ok) throw new Error(created.reason)
  const id = created.call.id
  await approveCall(world.deps, 'alice', id, created.call.bindingHash.toString('hex'))
  let claim = await claimCall(world.deps, 'alice', id)
  if (claim.kind !== 'claimed') throw new Error('not claimed')
  const asked = await finishCall(world.deps, 'alice', id, claim.run.runToken, { kind: 'needs_confirmation', confirmation: FORM })
  if (!asked.ok) throw new Error('not asked')
  await confirmCall(world.deps, 'alice', id, asked.call.confirmationId as string, 'ALLOW_ONCE')
  claim = await claimCall(world.deps, 'alice', id)
  if (claim.kind !== 'claimed') throw new Error('not claimed')
  const done = await finishCall(world.deps, 'alice', id, claim.run.runToken, {
    kind: 'succeeded',
    result: { content: [{ type: 'text', text: 'ok' }] },
  })
  if (!done.ok) throw new Error('not finished')
  return { call: done.call, world }
}

async function row(id: string) {
  const result = await db.pool.query(
    `SELECT status, decision, decided_by, args_hash, binding_hash, approved_hash, finished_at,
            args_sealed IS NOT NULL AS has_args, confirmation_sealed IS NOT NULL AS has_confirmation, result_sealed IS NOT NULL AS has_result
       FROM calls WHERE id = $1`,
    [id],
  )
  return result.rows[0]
}

describe('prune', () => {
  it('keeps everything of a call that finished just now', async () => {
    const { call, world } = await succeeded()
    await prune(world.deps)
    expect(await row(call.id)).toMatchObject({ has_args: true, has_confirmation: true, has_result: true })
  })

  it('clears the result 24 hours after the call finished', async () => {
    const { call, world } = await succeeded()
    await db.pool.query(`UPDATE calls SET result_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [call.id])
    const counts = await prune(world.deps)
    expect(counts.results).toBeGreaterThanOrEqual(1)
    expect(await row(call.id)).toMatchObject({ has_args: true, has_confirmation: true, has_result: false })
    const read = (await getCall(world.deps, 'alice', call.id)) as Call
    expect(read.resultExpired).toBe(true)
    expect(openCallResult(world.deps.config.historyKey, read)).toBeNull()
  })

  it('clears arguments and confirmation forms 30 days after the call finished, and keeps the decision record', async () => {
    const { call, world } = await succeeded()
    await db.pool.query(
      `UPDATE calls SET finished_at = clock_timestamp() - interval '30 days 1 minute',
                        result_expires_at = clock_timestamp() - interval '29 days' WHERE id = $1`,
      [call.id],
    )
    const counts = await prune(world.deps)
    expect(counts.arguments).toBeGreaterThanOrEqual(1)
    const after = await row(call.id)
    expect(after).toMatchObject({
      status: 'succeeded',
      decision: 'approve',
      decided_by: 'owner',
      has_args: false,
      has_confirmation: false,
      has_result: false,
    })
    expect(after.args_hash.equals(call.argsHash)).toBe(true)
    expect(after.binding_hash.equals(call.bindingHash)).toBe(true)
    expect(after.approved_hash.equals(call.bindingHash)).toBe(true)
  })

  it('does not clear the arguments of a call that is still open, however old', async () => {
    const world = await makeWorld(db)
    const created = await createCall(world.deps, {
      profile: 'alice',
      agentId: world.agentId,
      connectionId: world.connection.id,
      tool: 'send_message',
      arguments: SEND_ARGS,
    })
    if (!created.ok) throw new Error(created.reason)
    await db.pool.query(`UPDATE calls SET created_at = clock_timestamp() - interval '40 days' WHERE id = $1`, [created.call.id])
    await prune(world.deps)
    expect(await row(created.call.id)).toMatchObject({ status: 'pending', has_args: true })
  })

  it('sweeps calls whose time passed', async () => {
    const world = await makeWorld(db)
    const created = await createCall(world.deps, {
      profile: 'alice',
      agentId: world.agentId,
      connectionId: world.connection.id,
      tool: 'send_message',
      arguments: SEND_ARGS,
    })
    if (!created.ok) throw new Error(created.reason)
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [created.call.id])
    const counts = await prune(world.deps)
    expect(counts.expired).toBeGreaterThanOrEqual(1)
    expect((await row(created.call.id)).status).toBe('expired')
  })

  it('deletes expired sign-in flows and setup links, and keeps live ones', async () => {
    const world = await makeWorld(db)
    for (const offset of ['-1 second', '10 minutes']) {
      await db.pool.query(
        `INSERT INTO oauth_flows (state_hash, profile, connection_id, session_hash, sealed, expires_at)
         VALUES ($1, 'alice', $2, $3, $4, clock_timestamp() + $5::interval)`,
        [randomBytes(32), world.connection.id, randomBytes(32), randomBytes(40), offset],
      )
      await db.pool.query(
        `INSERT INTO setup_tokens (token_hash, profile, expires_at) VALUES ($1, 'alice', clock_timestamp() + $2::interval)`,
        [randomBytes(32), offset],
      )
    }
    const before = await db.pool.query(`SELECT (SELECT count(*) FROM oauth_flows)::int AS f, (SELECT count(*) FROM setup_tokens)::int AS t`)
    const counts = await prune(world.deps)
    expect(counts.oauthFlows).toBeGreaterThanOrEqual(1)
    expect(counts.setupTokens).toBeGreaterThanOrEqual(1)
    const after = await db.pool.query(
      `SELECT (SELECT count(*) FROM oauth_flows WHERE expires_at <= clock_timestamp())::int AS f,
              (SELECT count(*) FROM setup_tokens WHERE expires_at <= clock_timestamp())::int AS t,
              (SELECT count(*) FROM oauth_flows)::int AS live_f, (SELECT count(*) FROM setup_tokens)::int AS live_t`,
    )
    expect(after.rows[0]).toMatchObject({ f: 0, t: 0 })
    expect(after.rows[0].live_f).toBe(before.rows[0].f - counts.oauthFlows)
    expect(after.rows[0].live_t).toBe(before.rows[0].t - counts.setupTokens)
  })
})
