// The queue, the card and the decisions, through the API with a real
// session. The fake executor's run() goes through the call store, so the
// states are real. Guarantees 1, 2, 9, 12 and 23 as the owner's API shows them.

import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { type Call, approveCall, createCall } from '../../src/core/calls.ts'
import { associatedData, seal } from '../../src/core/seal.ts'
import type { Confirmation, Outcome } from '../../src/core/types.ts'
import type { CallDetail, CallList } from '../../src/decide/api-types.ts'
import { SEND_ARGS, separateClient, waitForLockWaiters } from '../core/fixtures.ts'
import { addPatternRule } from '../helpers/api-connection.ts'
import { RESULT_TEXT, json, makeHeldCall, makeHeldRequest, useApiFixture } from './fixture.ts'

const f = useApiFixture()

const FORM: Confirmation = {
  key: 'approval_choice',
  message: 'Send "A secret subject" to friend@example.com?',
  question: 'Allow tool-permit to use send_message for these recipients?',
  allowLabel: 'Allow once',
  requestState: 'opaque-state-1',
}

const post = (path: string, body: unknown) => f.alice.browser.request('POST', path, { body })
const card = async (id: string) => json<CallDetail>(await f.alice.browser.request('GET', `/api/calls/${id}`))
const sentFor = (id: string) => f.executor.sent.filter((run) => run.callId === id)

describe('the queue and the card', () => {
  it('the open list and the card show what the store holds', async () => {
    const { call } = await makeHeldCall(f, 'alice')
    const list = await json<CallList>(await f.alice.browser.request('GET', '/api/calls', { query: { view: 'open' } }))
    const summary = list.calls.find((item) => item.id === call.id)
    expect(summary).toEqual({
      id: call.id,
      agent: call.agentName,
      connection: call.connectionName,
      account: 'owner@example.com',
      tool: 'send_message',
      card: 'mail',
      request: null,
      httpStatus: null,
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      denyReason: null,
      error: null,
      createdAt: call.createdAt.toISOString(),
      expiresAt: call.expiresAt.toISOString(),
      finishedAt: null,
      agentWaiting: false,
    })
    expect(list.nextBefore).toBeNull()
    // The list has no bodies.
    expect(JSON.stringify(list)).not.toContain(SEND_ARGS.body)

    const detail = await card(call.id)
    expect(detail).toEqual({
      ...summary,
      bindingHash: call.bindingHash.toString('hex'),
      arguments: SEND_ARGS,
      confirmation: null,
      result: null,
      resultExpired: false,
    })
  })

  it('a made-up id or one that is not a uuid is 404', async () => {
    expect((await f.alice.browser.request('GET', `/api/calls/${randomUUID()}`)).status).toBe(404)
    expect((await f.alice.browser.request('GET', '/api/calls/not-a-uuid')).status).toBe(404)
  })

  it('a bad view is 400', async () => {
    expect((await f.alice.browser.request('GET', '/api/calls', { query: { view: 'everything' } })).status).toBe(400)
  })

  it('history lists finished calls, newest first, a page at a time', async () => {
    const first = await makeHeldCall(f, 'alice')
    const second = await makeHeldCall(f, 'alice')
    await post(`/api/calls/${first.call.id}/deny`, {})
    await post(`/api/calls/${second.call.id}/deny`, {})
    const page = await json<CallList>(await f.alice.browser.request('GET', '/api/calls', { query: { view: 'history' } }))
    const ids = page.calls.map((item) => item.id)
    expect(ids.indexOf(second.call.id)).toBeLessThan(ids.indexOf(first.call.id))
    expect(page.calls.every((item) => item.status === 'denied' || item.status === 'succeeded' || item.status === 'expired' || item.status === 'failed' || item.status === 'unknown')).toBe(true)
    const next = await json<CallList>(
      await f.alice.browser.request('GET', '/api/calls', { query: { view: 'history', before: second.call.id } }),
    )
    expect(next.calls.map((item) => item.id)).toContain(first.call.id)
    expect(next.calls.map((item) => item.id)).not.toContain(second.call.id)
  })

  it('a sealed column that does not open shows as null, says so in the log, and the rest of the card still shows', async () => {
    const { call } = await makeHeldCall(f, 'alice')
    // Arguments sealed for another call do not open under this call's id.
    await f.db.pool.query('UPDATE calls SET args_sealed = $2 WHERE id = $1', [
      call.id,
      seal(f.config.shared.historyKey, JSON.stringify(SEND_ARGS), associatedData.call(randomUUID(), 'args')),
    ])
    const detail = await card(call.id)
    expect(detail.arguments).toBeNull()
    expect(detail.bindingHash).toBe(call.bindingHash.toString('hex'))
    expect(f.logLines.some((line) => line.includes('"call_column_unreadable"') && line.includes('"args_sealed"') && line.includes(call.id))).toBe(true)

    // Approving it sends nothing: the claim cannot open the arguments.
    const approved = await json<CallDetail>(await post(`/api/calls/${call.id}/approve`, { bindingHash: detail.bindingHash }))
    expect(approved.status).toBe('failed')
    expect(approved.error).toBe('recheck:arguments')
    expect(sentFor(call.id)).toEqual([])
  })
})

describe('a call of the tool request', () => {
  const ISSUE = { method: 'POST', path: '/repos/o/r/issues?notify=a%20private%20query', json: { title: 'a private title' } }
  const REQUEST = {
    method: 'POST',
    host: 'api.github.com',
    path: '/repos/o/r/issues',
    query: 'notify=a%20private%20query',
    headers: { 'content-type': 'application/json' },
    body: '{"title":"a private title"}',
  }
  const WHERE = { method: 'POST', host: 'api.github.com', path: '/repos/o/r/issues' }
  beforeAll(() => {
    f.secrets.push('a private title', 'a%20private%20query', '/repos/o/r/issues', 'a private answer')
  })
  const listed = async (view: string, id: string) =>
    (await json<CallList>(await f.alice.browser.request('GET', '/api/calls', { query: { view } }))).calls.find((item) => item.id === id)
  const answer = (...texts: string[]): Outcome => ({ kind: 'succeeded', result: { content: texts.map((text) => ({ type: 'text', text })) } })
  const approve = async (call: Call) =>
    json<CallDetail>(await post(`/api/calls/${call.id}/approve`, { bindingHash: call.bindingHash.toString('hex') }))

  it('the list shows its method, host and path and no more of it, and the card shows the request as it is sent', async () => {
    const { call } = await makeHeldRequest(f, 'alice', ISSUE)
    const summary = await listed('open', call.id)
    expect(summary).toMatchObject({ tool: 'request', card: 'request', account: 'test key', request: WHERE, httpStatus: null })
    expect(JSON.stringify(summary)).not.toContain('private')
    expect(await card(call.id)).toEqual({
      ...summary,
      bindingHash: call.bindingHash.toString('hex'),
      arguments: REQUEST,
      confirmation: null,
      result: null,
      resultExpired: false,
    })
  })

  it.each([200, 403, 503])('guarantee 37: once it ran, the list and the card show the status %i', async (status) => {
    const { call } = await makeHeldRequest(f, 'alice', ISSUE)
    const text = `HTTP ${status}\ncontent-type: text/plain\n\na private answer`
    f.executor.outcomes.push(answer(text))
    const detail = await approve(call)
    expect(detail).toMatchObject({ status: 'succeeded', httpStatus: status, result: { content: [{ type: 'text', text }] } })
    const summary = await listed('history', call.id)
    expect(summary).toMatchObject({ status: 'succeeded', request: WHERE, httpStatus: status })
    expect(JSON.stringify(summary)).not.toContain('private')
  })

  it('a result of another form has no status: nothing is made up', async () => {
    for (const outcome of [answer('200'), answer('HTTP 2000\n'), answer(' HTTP 200\n'), answer('HTTP 200\n', 'more'), answer()]) {
      const { call } = await makeHeldRequest(f, 'alice', ISSUE)
      f.executor.outcomes.push(outcome)
      expect(await approve(call)).toMatchObject({ status: 'succeeded', httpStatus: null })
    }
  })

  it('once the result and then the arguments are no longer kept, they are null', async () => {
    const { call } = await makeHeldRequest(f, 'alice', ISSUE)
    f.executor.outcomes.push(answer('HTTP 200\n\nok'))
    await approve(call)
    await f.db.pool.query(`UPDATE calls SET result_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [call.id])
    expect(await listed('history', call.id)).toMatchObject({ request: WHERE, httpStatus: null })
    await f.db.pool.query('UPDATE calls SET args_sealed = NULL WHERE id = $1', [call.id])
    expect(await listed('history', call.id)).toMatchObject({ card: 'request', request: null, httpStatus: null })
  })

  it('a call that a rule denied shows no request', async () => {
    const { agentId, connectionId } = await makeHeldRequest(f, 'alice', ISSUE)
    await addPatternRule(f.db.pool, 'alice', { connectionId, match: { method: 'POST' }, action: 'deny' })
    const denied = await createCall(f.deps, { profile: 'alice', agentId, connectionId, tool: 'request', arguments: ISSUE })
    if (!denied.ok) throw new Error(denied.reason)
    expect(await listed('history', denied.call.id)).toMatchObject({ card: 'request', status: 'denied', decidedBy: 'rule', request: null })
    expect((await card(denied.call.id)).arguments).toBeNull()
  })

  it('arguments that do not open are null in the list too, and the other calls still show', async () => {
    const broken = await makeHeldRequest(f, 'alice', ISSUE)
    const fine = await makeHeldRequest(f, 'alice', ISSUE)
    await f.db.pool.query('UPDATE calls SET args_sealed = $2 WHERE id = $1', [
      broken.call.id,
      seal(f.config.shared.historyKey, JSON.stringify(REQUEST), associatedData.call(randomUUID(), 'args')),
    ])
    expect(await listed('open', broken.call.id)).toMatchObject({ card: 'request', request: null })
    expect(await listed('open', fine.call.id)).toMatchObject({ request: WHERE })
  })
})

describe('approve', () => {
  it('with the right hash runs the call once and answers with the result (guarantee 1)', async () => {
    const { call } = await makeHeldCall(f, 'alice')
    const response = await post(`/api/calls/${call.id}/approve`, { bindingHash: call.bindingHash.toString('hex') })
    expect(response.status).toBe(200)
    const detail = await json<CallDetail>(response)
    expect(detail.status).toBe('succeeded')
    expect(detail.decidedBy).toBe('owner')
    expect(detail.result).toEqual({ content: [{ type: 'text', text: RESULT_TEXT }] })
    expect(sentFor(call.id)).toHaveLength(1)
    expect(sentFor(call.id)[0]?.arguments).toEqual(SEND_ARGS)
  })

  it('with a wrong hash is 409 and runs nothing (guarantee 9)', async () => {
    const { call } = await makeHeldCall(f, 'alice')
    for (const bindingHash of ['0'.repeat(64), 'not-hex', call.bindingHash.toString('hex').toUpperCase()]) {
      const response = await post(`/api/calls/${call.id}/approve`, { bindingHash })
      expect(response.status).toBe(409)
      expect((await json(response)).code).toBe('binding_mismatch')
    }
    expect(f.executor.runCalls.filter((entry) => entry.endsWith(call.id))).toEqual([])
    expect((await card(call.id)).status).toBe('pending')
  })

  it('twice at once runs the call once (guarantee 9)', async () => {
    const { call } = await makeHeldCall(f, 'alice')
    const hash = call.bindingHash.toString('hex')
    // Hold the call's row so both approvals queue behind the lock, then let them go together.
    const holder = await separateClient(f.db)
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT 1 FROM calls WHERE id = $1 FOR UPDATE', [call.id])
      const racing = Promise.all([post(`/api/calls/${call.id}/approve`, { bindingHash: hash }), post(`/api/calls/${call.id}/approve`, { bindingHash: hash })])
      await waitForLockWaiters(f.db.pool, 2)
      await holder.query('COMMIT')
      const responses = await racing
      // The first approves and runs; the second finds the call approved,
      // running or finished, and runs nothing more.
      for (const response of responses) expect([200, 409]).toContain(response.status)
    } finally {
      await holder.end()
    }
    expect(sentFor(call.id)).toHaveLength(1)
    expect((await card(call.id)).status).toBe('succeeded')
  })

  it('a call that was approved and never run is only run, with the hash checked', async () => {
    const { call } = await makeHeldCall(f, 'alice')
    const hash = call.bindingHash.toString('hex')
    // The server stopped between the approval and the run.
    expect((await approveCall(f.deps, 'alice', call.id, hash)).ok).toBe(true)
    expect((await card(call.id)).status).toBe('approved')

    const wrong = await post(`/api/calls/${call.id}/approve`, { bindingHash: '1'.repeat(64) })
    expect(wrong.status).toBe(409)
    expect((await json(wrong)).code).toBe('binding_mismatch')
    expect(sentFor(call.id)).toEqual([])

    const detail = await json<CallDetail>(await post(`/api/calls/${call.id}/approve`, { bindingHash: hash }))
    expect(detail.status).toBe('succeeded')
    expect(sentFor(call.id)).toHaveLength(1)
  })

  it('after the call\'s expiry is 409 and runs nothing (guarantee 8 through the API)', async () => {
    const { call } = await makeHeldCall(f, 'alice')
    await f.db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [call.id])
    const response = await post(`/api/calls/${call.id}/approve`, { bindingHash: call.bindingHash.toString('hex') })
    expect(response.status).toBe(409)
    expect((await json(response)).code).toBe('expired')
    expect(sentFor(call.id)).toEqual([])
  })

  it('a decided call is 409 wrong_status', async () => {
    const { call } = await makeHeldCall(f, 'alice')
    await post(`/api/calls/${call.id}/deny`, {})
    const response = await post(`/api/calls/${call.id}/approve`, { bindingHash: call.bindingHash.toString('hex') })
    expect(response.status).toBe(409)
    expect((await json(response)).code).toBe('wrong_status')
  })
})

describe('deny', () => {
  it('stores the reason, and the call never runs (guarantee 2)', async () => {
    const { call } = await makeHeldCall(f, 'alice')
    const response = await post(`/api/calls/${call.id}/deny`, { reason: 'Not to this person.' })
    expect(response.status).toBe(200)
    const detail = await json<CallDetail>(response)
    expect(detail.status).toBe('denied')
    expect(detail.denyReason).toBe('Not to this person.')
    expect(detail.decidedBy).toBe('owner')
    const stored = await f.db.pool.query('SELECT deny_reason FROM calls WHERE id = $1', [call.id])
    expect(stored.rows[0].deny_reason).toBe('Not to this person.')
    expect(f.executor.runCalls.filter((entry) => entry.endsWith(call.id))).toEqual([])
  })

  it('after expiry is 409', async () => {
    const { call } = await makeHeldCall(f, 'alice')
    await f.db.pool.query(`UPDATE calls SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [call.id])
    const response = await post(`/api/calls/${call.id}/deny`, {})
    expect(response.status).toBe(409)
    expect((await json(response)).code).toBe('expired')
  })
})

describe('the tool server\'s form (guarantees 12 and 23)', () => {
  async function callWithForm() {
    const { call } = await makeHeldCall(f, 'alice')
    f.executor.outcomes.push({ kind: 'needs_confirmation', confirmation: FORM })
    const detail = await json<CallDetail>(await post(`/api/calls/${call.id}/approve`, { bindingHash: call.bindingHash.toString('hex') }))
    return { call, detail }
  }

  it('approve answers with the form on the same screen', async () => {
    const { detail } = await callWithForm()
    expect(detail.status).toBe('needs_confirmation')
    expect(detail.confirmation).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      message: FORM.message,
      question: FORM.question,
      allowLabel: FORM.allowLabel,
      round: 1,
    })
    // requestState is the tool server's and stays on the server.
    expect(JSON.stringify(detail)).not.toContain(FORM.requestState as string)
  })

  it('confirm with the form\'s id runs the retry with the answer', async () => {
    const { call, detail } = await callWithForm()
    const response = await post(`/api/calls/${call.id}/confirm`, { confirmationId: detail.confirmation?.id, choice: 'ALLOW_ONCE' })
    expect(response.status).toBe(200)
    const after = await json<CallDetail>(response)
    expect(after.status).toBe('succeeded')
    expect(after.confirmation).toBeNull()
    const runs = sentFor(call.id)
    expect(runs).toHaveLength(2)
    expect(runs[0]?.confirmation).toBeNull()
    expect(runs[1]?.confirmation).toEqual({ form: FORM, answer: 'ALLOW_ONCE' })
  })

  it('confirm with an old or made-up id is 409 and runs nothing', async () => {
    const { call, detail } = await callWithForm()
    const firstId = detail.confirmation?.id as string
    // A second form: the answer to the first must not confirm it.
    f.executor.outcomes.push({ kind: 'needs_confirmation', confirmation: { ...FORM, requestState: 'opaque-state-2' } })
    const second = await json<CallDetail>(await post(`/api/calls/${call.id}/confirm`, { confirmationId: firstId, choice: 'ALLOW_ONCE' }))
    expect(second.status).toBe('needs_confirmation')
    expect(second.confirmation?.round).toBe(2)
    expect(second.confirmation?.id).not.toBe(firstId)
    const runsBefore = sentFor(call.id).length

    for (const confirmationId of [firstId, randomUUID(), 'not-a-uuid']) {
      const response = await post(`/api/calls/${call.id}/confirm`, { confirmationId, choice: 'ALLOW_ONCE' })
      expect(response.status).toBe(409)
      expect((await json(response)).code).toBe('confirmation_mismatch')
    }
    expect(sentFor(call.id)).toHaveLength(runsBefore)
    expect((await card(call.id)).status).toBe('needs_confirmation')
  })

  it('any choice but ALLOW_ONCE is 400', async () => {
    const { call, detail } = await callWithForm()
    for (const choice of ['ALLOW_TOOL_ALWAYS', 'DENY_ONCE', 'allow_once', '', null]) {
      const response = await post(`/api/calls/${call.id}/confirm`, { confirmationId: detail.confirmation?.id, choice })
      expect(response.status).toBe(400)
    }
    const missing = await post(`/api/calls/${call.id}/confirm`, { confirmationId: detail.confirmation?.id })
    expect(missing.status).toBe(400)
    expect((await card(call.id)).status).toBe('needs_confirmation')
  })

  it('deny needs the form\'s id, and then denies without a run', async () => {
    const { call, detail } = await callWithForm()
    const runsBefore = sentFor(call.id).length
    for (const body of [{}, { confirmationId: randomUUID() }]) {
      const response = await post(`/api/calls/${call.id}/deny`, body)
      expect(response.status).toBe(409)
      expect((await json(response)).code).toBe('confirmation_mismatch')
    }
    const denied = await json<CallDetail>(await post(`/api/calls/${call.id}/deny`, { confirmationId: detail.confirmation?.id }))
    expect(denied.status).toBe('denied')
    expect(denied.confirmation).toBeNull()
    expect(sentFor(call.id)).toHaveLength(runsBefore)
  })

  it('confirm on a call that has no form is 409', async () => {
    const { call } = await makeHeldCall(f, 'alice')
    const response = await post(`/api/calls/${call.id}/confirm`, { confirmationId: randomUUID(), choice: 'ALLOW_ONCE' })
    expect(response.status).toBe(409)
    expect((await json(response)).code).toBe('wrong_status')
  })
})
