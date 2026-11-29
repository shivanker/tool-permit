// The flows of a call through the endpoint, with a fake runner that drives
// the real call store: allow, deny, ask (approved, denied, undecided), the
// receipts, check_call (guarantee 10), a client that goes away, an approval
// that nobody ran, the limits (guarantee 18), the notifier, and the log of a
// whole call (guarantee 21).

import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Call, approveCall, denyCall, getCall } from '../../src/core/calls.ts'
import type { Deps } from '../../src/core/types.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { SEND_ARGS, grant, makeConnection, makeProfiles, separateClient, setRule } from '../core/fixtures.ts'
import {
  type FakeBehaviour,
  type FakeRunner,
  type KeyedAgent,
  type RpcAnswer,
  callRequest,
  callRows,
  capturedDeps,
  fakeRunner,
  makeKeyedAgent,
  post,
  receiptId,
  resultText,
  startHttp,
  submitApp,
  succeeded,
  waitFor,
} from './helpers.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
  await makeProfiles(db.pool)
})

afterAll(async () => {
  await db.drop()
})

interface World {
  deps: Deps
  lines: string[]
  background: Promise<unknown>[]
  runner: FakeRunner
  app: Hono
  agent: KeyedAgent
  tool: string
  notified: Call[]
}

/**
 * A fresh agent with its own granted Gmail connection, so the tests do not
 * share limits. `rule` is the rule for its tool; none means ask.
 */
async function world(
  options: { rule?: 'allow' | 'deny'; hold?: number; behaviour?: FakeBehaviour; notify?: (profile: string, call: Call) => Promise<void> } = {},
): Promise<World> {
  const { deps, lines, background } = capturedDeps(db, { HOLD_SECONDS: String(options.hold ?? 1) })
  const suffix = randomBytes(3).toString('hex')
  const agent = await makeKeyedAgent(db.pool, 'alice', `agent-${suffix}`)
  const connection = await makeConnection(db.pool, deps, 'alice', `gmail-${suffix}`)
  await grant(db.pool, 'alice', agent.id, connection.id)
  if (options.rule !== undefined) {
    await setRule(db.pool, 'alice', { agentId: agent.id, connectionId: connection.id, tool: 'send_message', action: options.rule })
  }
  const runner = fakeRunner(deps, options.behaviour ?? succeeded('Message sent.'))
  const notified: Call[] = []
  const notify =
    options.notify ??
    (async (_profile: string, call: Call) => {
      notified.push(call)
    })
  return { deps, lines, background, runner, app: submitApp(deps, runner, notify), agent, tool: `gmail-${suffix}__send_message`, notified }
}

function send(w: World, args: unknown = SEND_ARGS, options: { signal?: AbortSignal } = {}): Promise<RpcAnswer> {
  return post(w.app, 'alice', w.agent.key, callRequest(w.tool, args), options)
}

function checkCall(w: World, id: string, agent: KeyedAgent = w.agent, profile = 'alice'): Promise<RpcAnswer> {
  return post(w.app, profile, agent.key, callRequest('check_call', { id }))
}

/** The only call of the world's agent, once it exists. */
async function theCall(w: World): Promise<Call> {
  await waitFor(async () => (await callRows(db.pool, w.agent.id)).length === 1)
  const id = (await callRows(db.pool, w.agent.id))[0]?.id as string
  return (await getCall(w.deps, 'alice', id)) as Call
}

/** The owner approves, and the decide module runs it, as it will. */
async function ownerApproves(w: World, call: Call): Promise<void> {
  const approved = await approveCall(w.deps, 'alice', call.id, call.bindingHash.toString('hex'))
  expect(approved.ok).toBe(true)
  await w.runner.run('alice', call.id)
}

describe('a rule decides at once', () => {
  it('allow: the call runs at once and the agent gets the result', async () => {
    const w = await world({ rule: 'allow' })
    const answer = await send(w)
    expect(answer.body?.result?.isError).not.toBe(true)
    expect(answer.body?.result?.content).toEqual([{ type: 'text', text: 'Message sent.' }])
    expect(answer.body?.result?.structuredContent).toEqual({ id: 'msg-1' })
    expect(w.runner.runs.length).toBe(1)
    expect(w.notified).toEqual([])
  })

  it('deny: an error result that names the owner\'s rule, and a row without arguments', async () => {
    const w = await world({ rule: 'deny' })
    const answer = await send(w)
    expect(answer.body?.result?.isError).toBe(true)
    expect(resultText(answer)).toContain('A rule set by the owner refuses this call')
    expect(resultText(answer)).toContain('Do not retry')
    const rows = await callRows(db.pool, w.agent.id)
    expect(rows.map((row) => row.status)).toEqual(['denied'])
    expect(rows[0]?.args_sealed).toBeNull()
    expect(w.runner.runs).toEqual([])
    expect(w.notified).toEqual([])
  })
})

describe('ask: the request holds while the owner decides', () => {
  it('the owner approves during the hold: the held request returns the result', async () => {
    const w = await world({ hold: 5 })
    const pending = send(w)
    const call = await theCall(w)
    expect(call.status).toBe('pending')
    // The owner's card knows that an agent waits.
    await waitFor(async () => ((await getCall(w.deps, 'alice', call.id)) as Call).agentWaiting)
    expect(w.notified.map((item) => item.id)).toEqual([call.id])

    await ownerApproves(w, call)
    const answer = await pending
    expect(answer.body?.result?.content).toEqual([{ type: 'text', text: 'Message sent.' }])
    const after = (await getCall(w.deps, 'alice', call.id)) as Call
    expect(after.status).toBe('succeeded')
    expect(after.agentWaiting).toBe(false)
  })

  it('the owner denies during the hold: the agent gets the reason', async () => {
    const w = await world({ hold: 5 })
    const pending = send(w)
    const call = await theCall(w)
    expect((await denyCall(w.deps, 'alice', call.id, { reason: 'Not to this person.' })).ok).toBe(true)
    const answer = await pending
    expect(answer.body?.result?.isError).toBe(true)
    expect(resultText(answer)).toContain('The owner denied this call. It did not run.')
    expect(resultText(answer)).toContain('Not to this person.')
    expect(resultText(answer)).toContain('Do not retry this call. Ask the user how to continue.')
    expect(w.runner.runs).toEqual([])
  })

  it('nobody decides within the hold: the receipt says it has not run, and check_call later returns the result', async () => {
    const w = await world({ hold: 1 })
    const started = Date.now()
    const answer = await send(w)
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    expect(answer.body?.result?.isError).not.toBe(true)
    const text = resultText(answer)
    expect(text).toContain('it had NOT run')
    // The state at the moment of the answer, not a promise about later.
    expect(text).toMatch(/^At the last check, the owner had not decided/)
    expect(text).toContain(`Do not call ${w.tool} again`)
    expect(text).toContain('check_call')
    const id = receiptId(answer)
    const call = (await getCall(w.deps, 'alice', id)) as Call
    expect(call.status).toBe('pending')
    expect(call.agentWaiting).toBe(false)

    // A check before the owner decides holds and gives the receipt again.
    const again = await checkCall(w, id)
    expect(resultText(again)).toContain('it had NOT run')

    await ownerApproves(w, call)
    const outcome = await checkCall(w, id)
    expect(outcome.body?.result?.content).toEqual([{ type: 'text', text: 'Message sent.' }])
  })

  it('two requests hold one call: when the first ends, the owner\'s card still shows that an agent waits', async () => {
    const w = await world({ hold: 2 })
    const first = send(w)
    const call = await theCall(w)
    await waitFor(async () => ((await getCall(w.deps, 'alice', call.id)) as Call).agentWaiting)
    await new Promise((resolve) => setTimeout(resolve, 700))
    // A check_call that starts later, and so holds until later.
    const second = checkCall(w, call.id)
    expect(resultText(await first)).toContain('it had NOT run')
    expect(((await getCall(w.deps, 'alice', call.id)) as Call).agentWaiting).toBe(true)
    expect(resultText(await second)).toContain('it had NOT run')
    expect(((await getCall(w.deps, 'alice', call.id)) as Call).agentWaiting).toBe(false)
  })

  it('two requests hold one call: when the later one ends first, the earlier one puts its time back at its next poll', async () => {
    const w = await world({ hold: 4 })
    const first = send(w)
    const call = await theCall(w)
    await waitFor(async () => ((await getCall(w.deps, 'alice', call.id)) as Call).agentWaiting)
    const firstUntil = ((await getCall(w.deps, 'alice', call.id)) as Call).waitingUntil as Date
    await new Promise((resolve) => setTimeout(resolve, 500))
    // A check_call that starts later, and so holds until later; then its client goes away.
    const controller = new AbortController()
    const second = post(w.app, 'alice', w.agent.key, callRequest('check_call', { id: call.id }), { signal: controller.signal }).catch(() => null)
    await waitFor(async () => (((await getCall(w.deps, 'alice', call.id)) as Call).waitingUntil?.getTime() ?? 0) > firstUntil.getTime())
    controller.abort()
    await second
    await waitFor(async () => w.lines.some((line) => line.includes('"event":"hold_ended"') && line.includes('"end":"client_gone"')))
    // The first request still holds the call: within one poll the card says so again.
    await waitFor(async () => ((await getCall(w.deps, 'alice', call.id)) as Call).agentWaiting, 2_500)
    expect(resultText(await first)).toContain('it had NOT run')
    expect(((await getCall(w.deps, 'alice', call.id)) as Call).agentWaiting).toBe(false)
  })

  it('a call that is running when the hold ends gets the in-progress receipt, which does not say it has not run; the run goes on in the background', async () => {
    const w = await world({ rule: 'allow', behaviour: 'hang', hold: 1 })
    const started = Date.now()
    // The runner does not return until release(): the answer must not wait for it.
    const answer = await send(w)
    expect(Date.now() - started).toBeLessThan(3_000)
    const text = resultText(answer)
    expect(answer.body?.result?.isError).not.toBe(true)
    expect(text).toContain('in progress')
    expect(text).not.toContain('NOT run')
    expect(text).toContain('check_call')
    const id = receiptId(answer)
    expect(((await getCall(w.deps, 'alice', id)) as Call).status).toBe('running')

    // The run was handed to the host, and is still going on.
    expect(w.background.length).toBe(1)
    const run = w.background[0] as Promise<unknown>
    expect(await Promise.race([run.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('pending'), 100))])).toBe('pending')
    w.runner.release()
    await run
    expect(((await getCall(w.deps, 'alice', id)) as Call).status).toBe('succeeded')
    expect((await checkCall(w, id)).body?.result?.content).toEqual([{ type: 'text', text: 'Finished late.' }])
  })
})

describe('guarantee 10: check_call answers only the agent that made the call', () => {
  it('another agent of the same profile, an agent of another profile and a made-up id all get "no such call"', async () => {
    const w = await world({ rule: 'allow' })
    const answer = await send(w)
    expect(answer.body?.result?.isError).not.toBe(true)
    const id = (await callRows(db.pool, w.agent.id))[0]?.id as string

    const sibling = await makeKeyedAgent(db.pool, 'alice', `sib-${randomBytes(3).toString('hex')}`)
    const stranger = await makeKeyedAgent(db.pool, 'bob', `str-${randomBytes(3).toString('hex')}`)
    const answers = [
      await checkCall(w, id, sibling),
      await checkCall(w, id, stranger, 'bob'),
      await checkCall(w, '00000000-0000-4000-8000-000000000000'),
      await checkCall(w, 'not-a-uuid'),
    ]
    for (const other of answers) {
      expect(other.body?.result?.isError).toBe(true)
      expect(resultText(other)).toBe(resultText(answers[0] as RpcAnswer))
    }
    expect(resultText(answers[0] as RpcAnswer)).toContain('There is no such call')
    // The owner of the call still gets it.
    expect((await checkCall(w, id)).body?.result?.content).toEqual([{ type: 'text', text: 'Message sent.' }])
  })

  it('a check_call, found or not, changes no other agent\'s call, even one past its time', async () => {
    const w = await world({ rule: 'allow' })
    await send(w)
    const own = (await callRows(db.pool, w.agent.id))[0]?.id as string
    const other = await world({ hold: 1 })
    const late = receiptId(await send(other))
    const running = receiptId(await send(other))
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [late])
    await db.pool.query(
      `UPDATE calls SET status = 'running', run_token = gen_random_uuid(), lease_until = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [running],
    )

    expect((await checkCall(w, own)).body?.result?.content).toEqual([{ type: 'text', text: 'Message sent.' }])
    expect(resultText(await checkCall(w, '00000000-0000-4000-8000-000000000000'))).toContain('There is no such call')
    expect(resultText(await checkCall(w, late))).toContain('There is no such call')

    const rows = await callRows(db.pool, other.agent.id)
    expect(rows.map((row) => [row.id, row.status])).toEqual([
      [late, 'pending'],
      [running, 'running'],
    ])
  })

  it('check_call with anything but { id } is refused', async () => {
    const w = await world()
    for (const args of [{}, { id: 1 }, { id: 'x', more: 1 }, undefined]) {
      const answer = await post(w.app, 'alice', w.agent.key, callRequest('check_call', args))
      expect(answer.body?.result?.isError).toBe(true)
      expect(resultText(answer)).toContain('takes exactly one argument')
    }
    // Arguments that are not an object do not even pass the envelope.
    const array = await post(w.app, 'alice', w.agent.key, callRequest('check_call', []))
    expect(array.body?.error?.code).toBe(-32602)
  })

  // Once as a 2025-era request (served by the SDK's streamable HTTP
  // transport) and once on 2026-07-28 (served by createMcpHandler).
  it.each(['2025-era', '2026-07-28'])('the client goes away during the hold (%s): polling stops, the call stays pending, waiting_until is cleared, and the call can be collected later', async (era) => {
    const w = await world({ hold: 20 })
    const http = await startHttp(w.app)
    try {
      const controller = new AbortController()
      const modern = era === '2026-07-28'
      const body = callRequest(w.tool, SEND_ARGS, modern
        ? { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } }
        : {})
      const request = fetch(`${http.url}/mcp/alice`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${w.agent.key}`,
          ...(modern ? { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': w.tool } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      }).catch(() => null)
      const call = await theCall(w)
      await waitFor(async () => ((await getCall(w.deps, 'alice', call.id)) as Call).agentWaiting)
      const abortedAt = Date.now()
      controller.abort()
      await request

      // The hold ends long before its 20 s, and says why.
      await waitFor(async () => w.lines.some((line) => line.includes('"event":"hold_ended"') && line.includes('"end":"client_gone"')), 5_000)
      expect(Date.now() - abortedAt).toBeLessThan(5_000)
      const after = (await getCall(w.deps, 'alice', call.id)) as Call
      expect(after.status).toBe('pending')
      expect(after.agentWaiting).toBe(false)
      // No more polls after the hold ended.
      const ended = w.lines.find((line) => line.includes('"event":"hold_ended"')) as string
      const polls = (JSON.parse(ended) as { polls: number }).polls
      await new Promise((resolve) => setTimeout(resolve, 600))
      expect(w.lines.filter((line) => line.includes('"event":"hold_ended"')).length).toBe(1)
      expect(polls).toBeLessThan(20)

      // The owner approves later; the agent collects the result.
      await ownerApproves(w, after)
      const outcome = await checkCall(w, call.id)
      expect(outcome.body?.result?.content).toEqual([{ type: 'text', text: 'Message sent.' }])
    } finally {
      await http.close()
    }
  })
})

describe('a connection that is not the agent\'s to use', () => {
  it('not granted, not connected, missing, or without the tool: the same answer at once, without waiting for any lock', async () => {
    const w = await world()
    const suffix = randomBytes(3).toString('hex')
    const ungranted = await makeConnection(db.pool, w.deps, 'alice', `other-${suffix}`)
    expect(ungranted.id).toBeDefined()
    const unconnected = await makeConnection(db.pool, w.deps, 'alice', `down-${suffix}`)
    await grant(db.pool, 'alice', w.agent.id, unconnected.id)
    await db.pool.query(`UPDATE connections SET status = 'needs_reauth' WHERE id = $1`, [unconnected.id])
    // Granted and connected, but the tool server's cached tool list lacks send_message.
    const toolless = await makeConnection(db.pool, w.deps, 'alice', `bare-${suffix}`)
    await grant(db.pool, 'alice', w.agent.id, toolless.id)
    await db.pool.query(`UPDATE connections SET tools = '[]'::jsonb WHERE id = $1`, [toolless.id])
    const names = [
      `other-${suffix}__send_message`,
      `down-${suffix}__send_message`,
      `none-${suffix}__send_message`,
      `bare-${suffix}__send_message`,
      w.tool.replace('send_message', 'reply'),
    ]

    // While the profile's row is locked, any creation would wait for it.
    const holder = await separateClient(db)
    try {
      await holder.query('BEGIN')
      await holder.query(`SELECT 1 FROM profiles WHERE name = 'alice' FOR UPDATE`)
      for (const name of names) {
        const started = Date.now()
        const answer = await post(w.app, 'alice', w.agent.key, callRequest(name, SEND_ARGS))
        expect(Date.now() - started).toBeLessThan(1_000)
        expect(resultText(answer)).toBe('There is no such tool. Nothing was stored and nothing ran. Use only the tools from the tool list.')
      }
    } finally {
      await holder.query('ROLLBACK')
      await holder.end()
    }
    expect(await callRows(db.pool, w.agent.id)).toEqual([])
  })
})

describe('an approval that nobody ran', () => {
  it('a call left approved with nobody running it is run by a later hold', async () => {
    const w = await world({ hold: 2 })
    const receipt = await send(w)
    const id = receiptId(receipt)
    const call = (await getCall(w.deps, 'alice', id)) as Call
    // Approved, but the server that approved it stopped before it ran the call.
    expect((await approveCall(w.deps, 'alice', id, call.bindingHash.toString('hex'))).ok).toBe(true)
    // ...more than IDLE_APPROVAL_SECONDS ago.
    await db.pool.query(`UPDATE calls SET decided_at = decided_at - interval '11 seconds' WHERE id = $1`, [id])
    expect(((await getCall(w.deps, 'alice', id)) as Call).approvedIdle).toBe(true)
    expect(w.runner.runs).toEqual([])

    const outcome = await checkCall(w, id)
    expect(w.runner.runs).toEqual([id])
    expect(outcome.body?.result?.content).toEqual([{ type: 'text', text: 'Message sent.' }])
  })

  it('a runner that leaves the call approved is started once per hold, not in a loop', async () => {
    const w = await world({ hold: 2, behaviour: 'noop' })
    const id = receiptId(await send(w))
    const call = (await getCall(w.deps, 'alice', id)) as Call
    await approveCall(w.deps, 'alice', id, call.bindingHash.toString('hex'))
    await db.pool.query(`UPDATE calls SET decided_at = decided_at - interval '11 seconds' WHERE id = $1`, [id])
    const answer = await checkCall(w, id)
    expect(w.runner.runs).toEqual([id])
    expect(resultText(answer)).toContain('in progress')
  })
})

describe('the answer for each final status', () => {
  it('a result past result_expires_at: it succeeded, and the result is no longer kept', async () => {
    const w = await world({ rule: 'allow' })
    await send(w)
    const id = (await callRows(db.pool, w.agent.id))[0]?.id as string
    await db.pool.query(`UPDATE calls SET result_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [id])
    const answer = await checkCall(w, id)
    expect(answer.body?.result?.isError).not.toBe(true)
    expect(resultText(answer)).toContain('succeeded')
    expect(resultText(answer)).toContain('no longer kept')
    expect(answer.text).not.toContain('Message sent.')
  })

  it('expired: it expired before it completed; the tool server did not perform it', async () => {
    const w = await world({ hold: 1 })
    const id = receiptId(await send(w))
    await db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [id])
    const answer = await checkCall(w, id)
    expect(answer.body?.result?.isError).toBe(true)
    expect(resultText(answer)).toContain('This call expired before it completed')
    expect(resultText(answer)).toContain('did not perform its action')
  })

  it('failed: the tool server did not perform it, with the error code', async () => {
    const w = await world({ rule: 'allow', behaviour: { kind: 'failed', error: 'http_403' } })
    const answer = await send(w)
    expect(answer.body?.result?.isError).toBe(true)
    expect(resultText(answer)).toContain('the tool server did not perform its action')
    expect(resultText(answer)).not.toContain('was not sent')
    expect(resultText(answer)).toContain('http_403')
  })

  it('unknown: it may have been sent, with the tool server\'s error text, and do not retry', async () => {
    const w = await world({
      rule: 'allow',
      behaviour: { kind: 'unknown', error: 'tool_error', result: { content: [{ type: 'text', text: 'Backend error 500.' }], isError: true } },
    })
    const answer = await send(w)
    expect(answer.body?.result?.isError).toBe(true)
    const text = resultText(answer)
    expect(text).toContain('may or may not have been sent')
    expect(text).toContain('Backend error 500.')
    expect(text).toContain('Do not retry. Ask the user to check the Sent folder.')
  })
})

describe('guarantee 18: an agent over its limits is refused, and other agents are not', () => {
  it('the sixth open call is refused with a clear error and makes no row; another agent is not affected', async () => {
    const w = await world({ hold: 1 })
    // Five calls that wait for the owner, at once.
    const five = await Promise.all([0, 1, 2, 3, 4].map(() => send(w)))
    for (const answer of five) expect(resultText(answer)).toContain('it had NOT run')
    const sixth = await send(w)
    expect(sixth.body?.result?.isError).toBe(true)
    expect(resultText(sixth)).toContain('Too many of your calls are waiting')
    expect((await callRows(db.pool, w.agent.id)).length).toBe(5)

    const other = await world({ hold: 1 })
    expect(resultText(await send(other))).toContain('it had NOT run')
  })

  it('an agent with an empty budget gets 429, and another agent does not', async () => {
    const w = await world()
    const other = await world()
    await db.pool.query('UPDATE agents SET tokens = 0, tokens_at = clock_timestamp() WHERE id = $1', [w.agent.id])
    const refused = await post(w.app, 'alice', w.agent.key, callRequest('check_call', { id: 'x' }))
    expect(refused.status).toBe(429)
    const fine = await post(other.app, 'alice', other.agent.key, callRequest('check_call', { id: 'x' }))
    expect(fine.status).toBe(200)
  })
})

describe('the notifier', () => {
  it('is told about a pending call, and its failure does not touch the call', async () => {
    const w = await world({
      hold: 1,
      notify: async () => {
        throw new Error('push service down')
      },
    })
    const answer = await send(w)
    expect(resultText(answer)).toContain('it had NOT run')
    expect(w.lines.some((line) => line.includes('"event":"notify_failed"'))).toBe(true)
  })

  it('a notifier that never answers delays the answer by at most 3 s', async () => {
    const w = await world({ hold: 1, notify: () => new Promise<void>(() => {}) })
    const started = Date.now()
    const answer = await send(w)
    expect(Date.now() - started).toBeLessThan(4_500)
    expect(resultText(answer)).toContain('it had NOT run')
    expect(w.lines.some((line) => line.includes('"event":"notify_slow"'))).toBe(true)
  })
})

describe('guarantee 21: the log never carries arguments, results or keys', () => {
  it('the log of a whole held call, approved and collected, has no argument value, no result text and no key', async () => {
    const secret = randomBytes(6).toString('hex')
    const args = { to: [`friend-${secret}@example.com`], subject: `Subject ${secret}`, body: `Body ${secret}` }
    const w = await world({ hold: 3, behaviour: succeeded(`Result ${secret}`) })
    const pending = send(w, args)
    const call = await theCall(w)
    await ownerApproves(w, call)
    const answer = await pending
    expect(answer.text).toContain(`Result ${secret}`)
    expect((await checkCall(w, call.id)).text).toContain(`Result ${secret}`)
    // A refused call, whose problem names a field.
    await send(w, { ...args, htmlBody: `<b>${secret}</b>` })

    expect(w.lines.length).toBeGreaterThan(3)
    const log = w.lines.join('\n')
    expect(log).toContain('"event":"call_created"')
    expect(log).not.toContain(secret)
    expect(log).not.toContain(w.agent.key.slice(4))
  })
})
