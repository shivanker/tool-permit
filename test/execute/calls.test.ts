// callTool against the fake Google: one row of "What counts as failed, and
// what as unknown" per test, each with the number of tools/call requests that
// reached the tool server. Guarantees 11 (an unclear answer is unknown,
// nothing retries), 12 (Google's form; only ALLOW_ONCE is ever sent; a form
// we do not understand fails the call) and 27 (one tools/call per approval,
// two only after a 401).

import { createServer } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import type { Outcome } from '../../src/core/types.ts'
import type { CallToolRequest } from '../../src/execute/index.ts'
import { publishTokens } from '../../src/execute/vault.ts'
import type { RecordedRequest } from '../fake-google/server.ts'
import { bearerOf, connectionRow, expectCleanLog, type Harness, startHarness } from './harness.ts'
import { startSelfSignedTlsServer } from './tls-server.ts'

let h: Harness
let connectionId: string
let generation: number
/** Every tools/call of every test, for the check that only ALLOW_ONCE was ever sent. */
const allCalls: RecordedRequest[] = []

beforeAll(async () => {
  h = await startHarness()
  connectionId = await h.createConnection()
  await h.connect(connectionId)
  generation = (await connectionRow(h, connectionId)).generation
})
afterAll(async () => {
  expectCleanLog(h)
  await h.stop()
})
beforeEach(() => {
  h.fake.reset()
  h.fake.switches.confirmationRounds = 0
})
afterEach(() => {
  allCalls.push(...h.fake.toolCalls())
})

/** Calls send_message with fresh arguments; returns the outcome and how often beforeSend was asked. */
async function call(overrides: Partial<CallToolRequest> = {}, answers?: boolean[]) {
  const counter = h.counter(answers)
  const outcome = await h.callTool({
    profile: 'alice',
    connectionId,
    generation,
    tool: 'send_message',
    arguments: h.mailArgs(),
    beforeSend: counter.beforeSend,
    timeoutMs: 2_000,
    ...overrides,
  })
  return { outcome, marks: counter.calls() }
}

const calls = () => h.fake.toolCalls().length

describe('succeeded', () => {
  test('a complete result without isError is succeeded, after one tools/call', async () => {
    const { outcome, marks } = await call()
    expect(outcome.kind).toBe('succeeded')
    if (outcome.kind === 'succeeded') {
      expect(outcome.result.content).toEqual([{ type: 'text', text: expect.stringContaining('"labelIds":["SENT"]') }])
      expect(outcome.result.structuredContent).toMatchObject({ labelIds: ['SENT'] })
    }
    expect(calls()).toBe(1)
    expect(marks).toBe(1)
    expect(h.fake.sentMail).toHaveLength(1)
  })

  test('an answer as Server-Sent Events is read the same way', async () => {
    h.fake.switches.sse = true
    const { outcome } = await call()
    expect(outcome.kind).toBe('succeeded')
    expect(calls()).toBe(1)
  })

  test('the request carries the catalogue\'s arguments, the 2026-07-28 envelope and form elicitation, and nothing of the agent', async () => {
    const args = h.mailArgs()
    await call({ arguments: args })
    const [request] = h.fake.toolCalls()
    const body = request!.body as { params: Record<string, unknown> }
    expect(Object.keys(body.params).sort()).toEqual(['_meta', 'arguments', 'name'])
    expect(body.params.name).toBe('send_message')
    expect(body.params.arguments).toEqual(args)
    expect(body.params._meta).toEqual({
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'tool-permit', version: '2' },
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
    })
    expect(request!.headers['mcp-protocol-version']).toBe('2026-07-28')
  })
})

describe('a streamed answer that ends cleanly decides', () => {
  test('a refusal alone on a stream that ends cleanly is failed', async () => {
    h.fake.switches.toolCall = 'stream'
    h.fake.switches.stream = ['refusal']
    expect((await call()).outcome).toEqual({ kind: 'failed', error: 'rpc_-32602' })
  })

  test('a success alone on a stream that ends cleanly is succeeded', async () => {
    h.fake.switches.toolCall = 'stream'
    h.fake.switches.stream = ['success']
    expect((await call()).outcome.kind).toBe('succeeded')
  })
})

describe('failed: nothing can have been sent', () => {
  test('beforeSend returning false sends nothing', async () => {
    const { outcome, marks } = await call({}, [false])
    expect(outcome).toEqual({ kind: 'failed', error: 'not_dispatched' })
    expect(marks).toBe(1)
    expect(calls()).toBe(0)
    expect(h.fake.requests.filter((request) => request.path === '/mcp/v1')).toHaveLength(0)
  })

  test('HTTP 401 twice is failed: two tools/call, each after its own beforeSend', async () => {
    h.fake.switches.rejectAllTokens = true
    const { outcome, marks } = await call()
    expect(outcome).toEqual({ kind: 'failed', error: 'http_401' })
    expect(calls()).toBe(2)
    expect(marks).toBe(2)
    // The second went with a refreshed token.
    const [first, second] = h.fake.toolCalls()
    expect(bearerOf(second!)).not.toBe(bearerOf(first!))
  })

  test('after a 401, a beforeSend that says no stops the second request', async () => {
    h.fake.switches.rejectAllTokens = true
    const { outcome, marks } = await call({}, [true, false])
    expect(outcome).toEqual({ kind: 'failed', error: 'not_dispatched' })
    expect(marks).toBe(2)
    expect(calls()).toBe(1)
  })

  test('HTTP 403 is failed, after one tools/call', async () => {
    h.fake.switches.toolCall = 'status_403'
    expect((await call()).outcome).toEqual({ kind: 'failed', error: 'http_403' })
    expect(calls()).toBe(1)
  })

  test('a JSON-RPC invalid params error (-32602) is failed, after one tools/call', async () => {
    h.fake.switches.toolCall = 'rpc_invalid_params'
    expect((await call()).outcome).toEqual({ kind: 'failed', error: 'rpc_-32602' })
    expect(calls()).toBe(1)
  })

  test('an error result with Google\'s reason UserDeniedAction is failed', async () => {
    h.fake.switches.toolCall = 'user_denied'
    expect((await call()).outcome).toEqual({ kind: 'failed', error: 'user_denied' })
    expect(calls()).toBe(1)
  })

  test('an error result with Google\'s reason AdminPolicyBlock is failed', async () => {
    h.fake.switches.toolCall = 'admin_policy_block'
    expect((await call()).outcome).toEqual({ kind: 'failed', error: 'admin_policy_block' })
    expect(calls()).toBe(1)
  })

  test('reply and forward cannot be called: the catalogue refuses them and nothing is sent', async () => {
    for (const tool of ['reply', 'forward', 'no_such_tool']) {
      const { outcome, marks } = await call({ tool, arguments: { messageId: 'm1', to: ['a@example.com'] } })
      expect(outcome).toEqual({ kind: 'failed', error: 'tool_not_in_catalogue' })
      expect(marks).toBe(0)
    }
    expect(calls()).toBe(0)
  })

  test('arguments outside the catalogue\'s schema are refused before anything is sent', async () => {
    const { outcome } = await call({ arguments: { ...h.mailArgs(), htmlBody: '<b>hi</b>' } })
    expect(outcome).toEqual({ kind: 'failed', error: 'arguments_invalid' })
    expect(calls()).toBe(0)
  })

  test('a call for another generation than the stored one sends nothing', async () => {
    const { outcome } = await call({ generation: generation + 1 })
    expect(outcome).toEqual({ kind: 'failed', error: 'generation_changed' })
    expect(calls()).toBe(0)
  })

  test('a connection of another profile answers like one that does not exist', async () => {
    const { outcome } = await call({ profile: 'bob' })
    expect(outcome).toEqual({ kind: 'failed', error: 'no_such_connection' })
    expect(calls()).toBe(0)
  })
})

describe('unknown: it may have run', () => {
  test('an error result without Google\'s reason is unknown, and its text is kept', async () => {
    h.fake.switches.toolCall = 'error_result'
    const { outcome } = await call()
    expect(outcome).toEqual({
      kind: 'unknown',
      error: 'error_result',
      result: { content: [{ type: 'text', text: 'Internal error while sending.' }], isError: true },
    })
    expect(calls()).toBe(1)
  })

  test('HTTP 500 is unknown, and nothing retries it', async () => {
    h.fake.switches.toolCall = 'status_500'
    expect((await call()).outcome).toEqual({ kind: 'unknown', error: 'http_500' })
    expect(calls()).toBe(1)
  })

  test('an answer that is not JSON is unknown', async () => {
    h.fake.switches.toolCall = 'not_json'
    expect((await call()).outcome).toEqual({ kind: 'unknown', error: 'bad_response' })
    expect(calls()).toBe(1)
  })

  test('a tool server that does not answer times out as unknown', async () => {
    h.fake.switches.toolCall = 'hang'
    const started = Date.now()
    expect((await call({ timeoutMs: 300 })).outcome).toEqual({ kind: 'unknown', error: 'timeout' })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(calls()).toBe(1)
  })

  test('a connection dropped after the mail was sent is unknown', async () => {
    h.fake.switches.toolCall = 'drop_after_send'
    expect((await call()).outcome).toEqual({ kind: 'unknown', error: 'connection_lost' })
    expect(h.fake.sentMail).toHaveLength(1)
    expect(calls()).toBe(1)
  })

  test('a connection dropped after the send, over SSE, is unknown', async () => {
    h.fake.switches.toolCall = 'drop_after_send'
    h.fake.switches.sse = true
    expect((await call()).outcome.kind).toBe('unknown')
    expect(calls()).toBe(1)
  })

  test('HTTP 421 is unknown, and the request is not sent again on a new connection', async () => {
    h.fake.switches.toolCall = 'status_421'
    const { outcome, marks } = await call()
    expect(outcome).toEqual({ kind: 'unknown', error: 'http_421' })
    expect(calls()).toBe(1)
    expect(marks).toBe(1)
    expect(h.fake.sentMail).toHaveLength(0)
  })

  test.each([
    ['another id', 'wrong_id'],
    ['the sent id as another type', 'string_id'],
    ['an unrelated error line before the real answer, in a stream', 'stray_error_line'],
  ] as const)('an answer with %s decides nothing: unknown, and quickly', async (_name, toolCall) => {
    h.fake.switches.toolCall = toolCall
    const started = Date.now()
    const { outcome } = await call({ timeoutMs: 5_000 })
    expect(outcome).toEqual({ kind: 'unknown', error: 'foreign_response' })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(h.fake.sentMail).toHaveLength(1)
    expect(calls()).toBe(1)
  })

  test.each([
    // JSON.parse keeps the last of two keys; another reader may keep the first.
    ['two id keys, the sent id last', 'duplicate_id', 'bad_response'],
    // Both become the sent id as a double; only their text says they are not it.
    ['the sent id plus a fraction too small for a double', 'fractional_id', 'foreign_response'],
    ['the sent id written with an exponent', 'exponent_id', 'foreign_response'],
  ] as const)('a JSON refusal whose envelope has %s decides nothing: unknown', async (_name, toolCall, error) => {
    h.fake.switches.toolCall = toolCall
    const { outcome } = await call()
    expect(outcome).toEqual({ kind: 'unknown', error })
    expect(h.fake.sentMail).toHaveLength(1)
    expect(calls()).toBe(1)
  })

  test('an answer longer than 1 MiB is unknown: reading stops at the limit', async () => {
    h.fake.switches.toolCall = 'oversized'
    expect((await call()).outcome).toEqual({ kind: 'unknown', error: 'response_too_large' })
    expect(h.fake.sentMail).toHaveLength(1)
    expect(calls()).toBe(1)
  })

  test('an event stream longer than 1 MiB is unknown, before its answer is read', async () => {
    h.fake.switches.toolCall = 'oversized_stream'
    const started = Date.now()
    expect((await call({ timeoutMs: 5_000 })).outcome).toEqual({ kind: 'unknown', error: 'stream_broken' })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(h.fake.sentMail).toHaveLength(1)
    expect(calls()).toBe(1)
  })

  test.each([
    ['a refusal, then a success, on one stream', ['refusal', 'pause', 'success'], 'foreign_response'],
    ['a refusal and a success in one read', ['refusal', 'success'], 'foreign_response'],
    ['a success, then a refusal', ['success', 'pause', 'refusal'], 'foreign_response'],
    ['a malformed event after a refusal', ['refusal', 'pause', 'malformed'], 'bad_event'],
    ['a malformed event after a success', ['success', 'pause', 'malformed'], 'bad_event'],
    ['a malformed event before a refusal', ['malformed', 'refusal'], 'bad_event'],
    ['a stream cut after a refusal', ['refusal', 'pause', 'cut'], 'stream_broken'],
    ['a stream cut after a success', ['success', 'pause', 'cut'], 'stream_broken'],
    ['a stream left open after a refusal', ['refusal', 'open'], 'timeout'],
    // The body ends normally, but in the middle of an event: an event-stream
    // parser drops that event without a word, so the refusal before it
    // would look like the whole answer.
    ['a refusal, then an unfinished event, then a normal end', ['refusal', 'unfinished'], 'stream_broken'],
    ['a refusal, a pause, then an unfinished event', ['refusal', 'pause', 'unfinished'], 'stream_broken'],
    ['a success, then an unfinished event', ['success', 'unfinished'], 'stream_broken'],
  ] as const)('a streamed answer stays provisional until its stream ends cleanly: %s is unknown', async (_name, stream, error) => {
    h.fake.switches.toolCall = 'stream'
    h.fake.switches.stream = [...stream]
    const started = Date.now()
    const { outcome } = await call({ timeoutMs: 1_000 })
    expect(outcome).toEqual({ kind: 'unknown', error })
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(h.fake.sentMail).toHaveLength(1)
    expect(calls()).toBe(1)
  })

  test('a redirect is not followed and is unknown', async () => {
    h.fake.switches.toolCall = 'redirect'
    expect((await call()).outcome).toEqual({ kind: 'unknown', error: 'redirect' })
    expect(calls()).toBe(1)
  })
})

describe('Google\'s confirmation form', () => {
  test('round trip: the form becomes needs_confirmation; the answer resends the same arguments and requestState with ALLOW_ONCE', async () => {
    h.fake.switches.confirmationRounds = 1
    const args = h.mailArgs()
    const first = await call({ arguments: args })
    expect(first.outcome.kind).toBe('needs_confirmation')
    if (first.outcome.kind !== 'needs_confirmation') return
    const { confirmation } = first.outcome
    expect(confirmation).toEqual({
      key: 'approval_choice',
      message: expect.stringContaining((args.to as string[])[0]!),
      question: 'Allow tool-permit to use send_message for these recipients?',
      allowLabel: 'Allow once',
      requestState: expect.stringContaining('elicitationId'),
    })
    expect(h.fake.sentMail).toHaveLength(0)

    const second = await call({ arguments: args, confirmation: { key: confirmation.key, requestState: confirmation.requestState } })
    expect(second.outcome.kind).toBe('succeeded')
    expect(h.fake.sentMail).toHaveLength(1)
    const [initial, retry] = h.fake.toolCalls().map((request) => (request.body as { params: Record<string, unknown> }).params)
    expect(retry!.arguments).toEqual(initial!.arguments)
    expect(retry!.requestState).toBe(confirmation.requestState)
    expect(retry!.inputResponses).toEqual({ approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } } })
    expect(calls()).toBe(2)
  })

  test('a second and a third round are each a new needs_confirmation with a new requestState', async () => {
    h.fake.switches.confirmationRounds = 3
    const args = h.mailArgs()
    const states: string[] = []
    let outcome: Outcome = (await call({ arguments: args })).outcome
    while (outcome.kind === 'needs_confirmation') {
      states.push(outcome.confirmation.requestState!)
      outcome = (await call({ arguments: args, confirmation: { key: 'approval_choice', requestState: outcome.confirmation.requestState } })).outcome
    }
    expect(outcome.kind).toBe('succeeded')
    expect(states).toHaveLength(3)
    expect(new Set(states).size).toBe(3)
    expect(h.fake.sentMail).toHaveLength(1)
  })

  test('an answer with changed arguments does not send: Google refuses it', async () => {
    h.fake.switches.confirmationRounds = 1
    const first = await call()
    if (first.outcome.kind !== 'needs_confirmation') throw new Error('expected a form')
    const { outcome } = await call({ confirmation: { key: 'approval_choice', requestState: first.outcome.confirmation.requestState } })
    expect(outcome).toEqual({ kind: 'failed', error: 'rpc_-32602' })
    expect(h.fake.sentMail).toHaveLength(0)
  })

  test.each(['two_inputs', 'other_key', 'no_allow_once', 'two_required'] as const)('a form of another shape (%s) is unknown and nothing answers it', async (form) => {
    h.fake.switches.confirmationRounds = 1
    h.fake.switches.form = form
    expect((await call()).outcome).toEqual({ kind: 'unknown', error: 'unexpected_input_request' })
    expect(calls()).toBe(1)
    expect(h.fake.sentMail).toHaveLength(0)
  })

  test.each(['number', 'none'] as const)('a form whose requestState is %s is unknown and nothing answers it', async (requestState) => {
    h.fake.switches.confirmationRounds = 1
    h.fake.switches.requestState = requestState
    expect((await call()).outcome).toEqual({ kind: 'unknown', error: 'unexpected_input_request' })
    expect(calls()).toBe(1)
    expect(h.fake.sentMail).toHaveLength(0)
    const [request] = h.fake.toolCalls()
    expect((request!.body as { params: Record<string, unknown> }).params.inputResponses).toBeUndefined()
  })

  test('a confirmation under another key, or without a requestState, is refused before anything is sent', async () => {
    for (const confirmation of [
      { key: 'choice', requestState: 'x' },
      { key: 'approval_choice', requestState: null },
      { key: 'approval_choice', requestState: '' },
    ]) {
      const { outcome, marks } = await call({ confirmation })
      expect(outcome).toEqual({ kind: 'failed', error: 'bad_confirmation' })
      expect(marks).toBe(0)
    }
    expect(calls()).toBe(0)
  })

  test('no request of any test carried a choice other than ALLOW_ONCE, and Google recorded no standing approval', () => {
    const choices = allCalls.flatMap((request) => {
      const responses = (request.body as { params: { inputResponses?: Record<string, { content?: Record<string, unknown> }> } }).params
        .inputResponses
      return responses === undefined ? [] : Object.values(responses).map((response) => response.content?.approval_choice)
    })
    expect(choices.length).toBeGreaterThan(0)
    expect(new Set(choices)).toEqual(new Set(['ALLOW_ONCE']))
    expect(h.fake.standingApprovals).toEqual([])
  })
})

describe('a tool server that cannot be reached', () => {
  test('a TLS handshake that fails at the certificate is failed: no request can be written before the handshake', async () => {
    const tls = await startSelfSignedTlsServer()
    const behind = await startHarness({ TEST_GOOGLE_BASE_URL: tls.baseUrl })
    try {
      const id = await behind.createConnection()
      await behind.db.pool.query(
        `UPDATE connections SET url = $2, status = 'connected', account_sub = 's', generation = 1 WHERE id = $1`,
        [id, `${tls.baseUrl}/mcp/v1`],
      )
      const client = await behind.db.pool.connect()
      try {
        await publishTokens(client, behind.config.execute.vaultKey, 'alice', id, 1, {
          tokens: { access_token: 'ya29.test', token_type: 'Bearer', refresh_token: '1//test' },
          discovery: null,
        })
      } finally {
        client.release()
      }
      const counter = behind.counter()
      const outcome = await behind.callTool({
        profile: 'alice',
        connectionId: id,
        generation: 1,
        tool: 'send_message',
        arguments: behind.mailArgs(),
        beforeSend: counter.beforeSend,
      })
      expect(outcome).toEqual({ kind: 'failed', error: 'connect_failed' })
      expect(counter.calls()).toBe(1)
      // The connection was really made, and the handshake never finished.
      expect(tls.connections).toBe(1)
      expect(tls.handshakes).toBe(0)
      expect(tls.bytes).toBe(0)
    } finally {
      await behind.stop()
      await tls.stop()
    }
  })

  test('a refused connection is failed: the request was never written', async () => {
    // A port that nothing listens on.
    const port = await new Promise<number>((resolve) => {
      const server = createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = server.address() as { port: number }
        server.close(() => resolve(free))
      })
    })
    const down = await startHarness({ TEST_GOOGLE_BASE_URL: `http://127.0.0.1:${port}` })
    try {
      const id = await down.createConnection()
      await down.db.pool.query(
        `UPDATE connections SET url = $2, status = 'connected', account_sub = 's', generation = 1 WHERE id = $1`,
        [id, `http://127.0.0.1:${port}/mcp/v1`],
      )
      const client = await down.db.pool.connect()
      try {
        await publishTokens(client, down.config.execute.vaultKey, 'alice', id, 1, {
          tokens: { access_token: 'ya29.test', token_type: 'Bearer', refresh_token: '1//test' },
          discovery: null,
        })
      } finally {
        client.release()
      }
      const counter = down.counter()
      const outcome = await down.callTool({
        profile: 'alice',
        connectionId: id,
        generation: 1,
        tool: 'send_message',
        arguments: down.mailArgs(),
        beforeSend: counter.beforeSend,
      })
      expect(outcome).toEqual({ kind: 'failed', error: 'connect_failed' })
      expect(counter.calls()).toBe(1)
    } finally {
      await down.stop()
    }
  })
})
