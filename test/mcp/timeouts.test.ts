// The hold's deadline bounds the request: a statement that waits for a row
// lock, or a body that stalls, cannot keep a request open long after it.
// Each statement of the endpoint is limited (REQUEST_STATEMENT_TIMEOUT_MS,
// 5 s), and so is the reading of the body (BODY_READ_MS, 5 s). A timeout
// after the call exists keeps the "it may or may not run" answer.

import { randomBytes } from 'node:crypto'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Call } from '../../src/core/calls.ts'
import type { Deps, Runner } from '../../src/core/types.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { SEND_ARGS, grant, makeConnection, makeProfiles, separateClient, setRule } from '../core/fixtures.ts'
import { type KeyedAgent, callRequest, capturedDeps, fakeRunner, makeKeyedAgent, post, receiptId, resultText, submitApp, waitFor } from './helpers.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
  await makeProfiles(db.pool)
})

afterAll(async () => {
  await db.drop()
})

async function world(options: { rule?: 'allow' } = {}): Promise<{ deps: Deps; lines: string[]; agent: KeyedAgent; tool: string; connectionId: string }> {
  const { deps, lines } = capturedDeps(db, { HOLD_SECONDS: '1' })
  const suffix = randomBytes(3).toString('hex')
  const agent = await makeKeyedAgent(db.pool, 'alice', `agent-${suffix}`)
  const connection = await makeConnection(db.pool, deps, 'alice', `gmail-${suffix}`)
  await grant(db.pool, 'alice', agent.id, connection.id)
  if (options.rule !== undefined) {
    await setRule(db.pool, 'alice', { agentId: agent.id, connectionId: connection.id, tool: 'send_message', action: options.rule })
  }
  return { deps, lines, agent, tool: `gmail-${suffix}__send_message`, connectionId: connection.id }
}

/** Locks the call's row from another connection until `release` is called (or 15 s pass). */
async function lockRow(id: string): Promise<{ release: () => Promise<void> }> {
  const client: pg.Client = await separateClient(db)
  await client.query('BEGIN')
  await client.query('SELECT 1 FROM calls WHERE id = $1 FOR UPDATE', [id])
  let released = false
  const release = async () => {
    if (released) return
    released = true
    await client.query('ROLLBACK').catch(() => {})
    await client.end().catch(() => {})
  }
  // Without the limits, the request would wait this long.
  setTimeout(() => void release(), 15_000)
  return { release }
}

describe('a statement that waits for a row lock', () => {
  it('the clearing of waiting_until gives up, and the agent gets its receipt soon after the hold', async () => {
    const w = await world()
    let lock: { release: () => Promise<void> } | undefined
    const notify = async (_profile: string, call: Call) => {
      // The call exists and the hold has begun; now its row is locked.
      await waitFor(async () => {
        const row = await db.pool.query<{ waiting: boolean }>('SELECT waiting_until IS NOT NULL AS waiting FROM calls WHERE id = $1', [call.id])
        return row.rows[0]?.waiting === true
      })
      lock = await lockRow(call.id)
    }
    const app = submitApp(w.deps, fakeRunner(w.deps), notify)
    try {
      const started = Date.now()
      const answer = await post(app, 'alice', w.agent.key, callRequest(w.tool, SEND_ARGS))
      // A 1 s hold and one 5 s statement, not the 15 s of the lock.
      expect(Date.now() - started).toBeLessThan(9_000)
      expect(resultText(answer)).toContain('It has NOT run')
      expect(w.lines.some((line) => line.includes('"event":"hold_clear_failed"'))).toBe(true)
      receiptId(answer)
    } finally {
      await lock?.release()
    }
  }, 20_000)

  it('check_call of a call past its time whose row is locked: an error that says nothing about the call, within the limit', async () => {
    const w = await world()
    const app = submitApp(w.deps, fakeRunner(w.deps))
    const id = receiptId(await post(app, 'alice', w.agent.key, callRequest(w.tool, SEND_ARGS)))
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [id])
    const lock = await lockRow(id)
    try {
      const started = Date.now()
      const answer = await post(app, 'alice', w.agent.key, callRequest('check_call', { id }))
      expect(Date.now() - started).toBeLessThan(8_000)
      expect(answer.body?.result?.isError).toBe(true)
      expect(resultText(answer)).toContain('This says nothing about whether the call ran')
    } finally {
      await lock.release()
    }
  }, 20_000)

  it('a timeout after the call exists: the answer gives the id and does not say that it did not run', async () => {
    const w = await world({ rule: 'allow' })
    let lock: { release: () => Promise<void> } | undefined
    // A runner that leaves the call approved but past its time, with its row
    // locked: the hold's first read must settle it and cannot get the lock.
    const runner: Runner = {
      async run(_profile, callId) {
        await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [callId])
        lock = await lockRow(callId)
      },
    }
    const app = submitApp(w.deps, runner)
    try {
      const started = Date.now()
      const answer = await post(app, 'alice', w.agent.key, callRequest(w.tool, SEND_ARGS))
      expect(Date.now() - started).toBeLessThan(8_000)
      const text = resultText(answer)
      expect(answer.body?.result?.isError).toBe(true)
      expect(text).toContain('may or may not run')
      expect(text).not.toContain('nothing ran')
      expect(text).toMatch(/Call id: [0-9a-f-]{36}/)
    } finally {
      await lock?.release()
    }
  }, 20_000)
})

describe('the budget, with the agent\'s row locked', () => {
  it('is refused with 503 within the statement limit, and the request goes no further', async () => {
    const w = await world()
    const app = submitApp(w.deps, fakeRunner(w.deps))
    const client: pg.Client = await separateClient(db)
    await client.query('BEGIN')
    await client.query('SELECT 1 FROM agents WHERE id = $1 FOR UPDATE', [w.agent.id])
    // Without the limit, the request would wait this long.
    const timer = setTimeout(() => void client.query('ROLLBACK').catch(() => {}), 15_000)
    try {
      const started = Date.now()
      const response = await app.request(
        new Request('http://localhost/mcp/alice', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${w.agent.key}` },
          body: JSON.stringify(callRequest(w.tool, SEND_ARGS)),
        }),
      )
      expect(response.status).toBe(503)
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_900)
      expect(Date.now() - started).toBeLessThan(8_000)
      expect(w.lines.some((line) => line.includes('"event":"mcp_unavailable"'))).toBe(true)
    } finally {
      clearTimeout(timer)
      await client.query('ROLLBACK').catch(() => {})
      await client.end().catch(() => {})
    }
    const count = await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM calls WHERE agent_id = $1', [w.agent.id])
    expect(count.rows[0]?.n).toBe(0)
  }, 20_000)
})

describe('a body that stalls', () => {
  it('is refused with 408 after 5 s, and makes no call', async () => {
    const w = await world()
    const app = submitApp(w.deps, fakeRunner(w.deps))
    const head = new TextEncoder().encode(JSON.stringify(callRequest(w.tool, SEND_ARGS)).slice(0, 40))
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Part of a body, and then nothing: the stream never closes.
        controller.enqueue(head)
      },
      cancel() {
        cancelled = true
      },
    })
    const started = Date.now()
    const response = await app.request(
      new Request('http://localhost/mcp/alice', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${w.agent.key}` },
        body: stream,
        duplex: 'half',
      } as RequestInit),
    )
    expect(response.status).toBe(408)
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_900)
    expect(Date.now() - started).toBeLessThan(7_000)
    expect(cancelled).toBe(true)
    const count = await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM calls WHERE agent_id = $1', [w.agent.id])
    expect(count.rows[0]?.n).toBe(0)
  }, 15_000)
})
