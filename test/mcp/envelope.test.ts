// What the endpoint refuses to read. Guarantee 4 (a request that cannot be
// read never creates a call) and guarantee 7 (an argument outside our schema
// is refused, and reply and forward do not exist).

import type { Hono } from 'hono'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Deps } from '../../src/core/types.ts'
import { createSdkHandler } from '../../src/submit/server.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { SEND_ARGS, grant, makeConnection, makeProfiles, setRule } from '../core/fixtures.ts'
import { type KeyedAgent, callRequest, capturedDeps, countCalls, fakeRunner, listRequest, makeKeyedAgent, post, resultText, submitApp } from './helpers.ts'

let db: TestDatabase
let deps: Deps
let app: Hono
let agent: KeyedAgent

beforeAll(async () => {
  db = await createTestDatabase()
  ;({ deps } = capturedDeps(db, { HOLD_SECONDS: '1' }))
  await makeProfiles(db.pool)
  agent = await makeKeyedAgent(db.pool, 'alice', 'claude')
  const connection = await makeConnection(db.pool, deps, 'alice', 'gmail')
  await grant(db.pool, 'alice', agent.id, connection.id)
  // Allow: if anything got through, it would make a call (and run it) at once.
  await setRule(db.pool, 'alice', { connectionId: connection.id, tool: 'send_message', action: 'allow' })
  app = submitApp(deps, fakeRunner(deps))
})

// One agent makes every request of this file, more than its budget of 60;
// the budget has its own tests (flows.test.ts).
beforeEach(async () => {
  await db.pool.query('UPDATE agents SET tokens = 60, tokens_at = clock_timestamp() WHERE id = $1', [agent.id])
})

afterAll(async () => {
  await db.drop()
})

const ARGS_TEXT = JSON.stringify(SEND_ARGS)

/** Sends `body` and expects a refusal that made no call. */
async function expectRefusedWithoutCall(body: string | Uint8Array, expectedStatus = 400): Promise<{ code: number | undefined }> {
  const before = await countCalls(db.pool)
  const answer = await post(app, 'alice', agent.key, body)
  expect(answer.status).toBe(expectedStatus)
  expect(answer.body?.result).toBeUndefined()
  expect(await countCalls(db.pool)).toBe(before)
  return { code: answer.body?.error?.code }
}

describe('guarantee 4: a request that cannot be read never creates a call', () => {
  it('a valid call does make one (so the refusals below are not a broken setup)', async () => {
    const before = await countCalls(db.pool)
    const answer = await post(app, 'alice', agent.key, callRequest('gmail__send_message', SEND_ARGS))
    expect(answer.status).toBe(200)
    expect(answer.body?.result?.isError).not.toBe(true)
    expect(await countCalls(db.pool)).toBe(before + 1)
  })

  it('a batch is refused', async () => {
    const { code } = await expectRefusedWithoutCall(JSON.stringify([callRequest('gmail__send_message', SEND_ARGS)]))
    expect(code).toBe(-32600)
  })

  it('a key repeated at depth is refused, with different values and with equal values', async () => {
    const different = `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"gmail__send_message","arguments":{"to":["a@example.com"],"subject":"s","body":"b","body":"other"}}}`
    const equal = `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"gmail__send_message","arguments":{"to":["a@example.com"],"subject":"s","body":"b","body":"b"}}}`
    const top = `{"jsonrpc":"2.0","id":7,"id":7,"method":"tools/call","params":{"name":"gmail__send_message","arguments":${ARGS_TEXT}}}`
    for (const body of [different, equal, top]) expect((await expectRefusedWithoutCall(body)).code).toBe(-32700)
  })

  it('an unknown top-level field is refused', async () => {
    const { code } = await expectRefusedWithoutCall(JSON.stringify({ ...callRequest('gmail__send_message', SEND_ARGS), extra: 1 }))
    expect(code).toBe(-32600)
  })

  it('an unknown field in params is refused, and so are inputResponses, requestState and task', async () => {
    for (const extra of [{ other: 1 }, { inputResponses: { approval_choice: { action: 'accept' } } }, { requestState: 'x' }, { task: { ttl: 1000 } }]) {
      const { code } = await expectRefusedWithoutCall(JSON.stringify(callRequest('gmail__send_message', SEND_ARGS, extra)))
      expect(code).toBe(-32602)
    }
  })

  it('a method outside the list is "method not found"', async () => {
    for (const method of ['resources/list', 'prompts/get', 'tasks/get', 'sampling/createMessage', 'logging/setLevel', 'subscriptions/listen', 'completion/complete']) {
      const { code } = await expectRefusedWithoutCall(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }))
      expect(code).toBe(-32601)
    }
  })

  it('a body over 256 KiB is refused, whether or not it declares its length', async () => {
    const big = JSON.stringify(callRequest('gmail__send_message', { ...SEND_ARGS, body: 'x'.repeat(260 * 1024) }))
    await expectRefusedWithoutCall(big, 413)
    // Without a Content-Length: a stream, counted while it is read.
    const before = await countCalls(db.pool)
    const bytes = new TextEncoder().encode(big)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += 16 * 1024) controller.enqueue(bytes.slice(at, at + 16 * 1024))
        controller.close()
      },
    })
    const response = await app.request(
      new Request('http://localhost/mcp/alice', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${agent.key}` },
        body: stream,
        duplex: 'half',
      } as RequestInit),
    )
    expect(response.status).toBe(413)
    expect(await countCalls(db.pool)).toBe(before)
  })

  it('a declared Content-Length over 256 KiB is refused at once, without reading the body', async () => {
    // A stream that would never end: if the server read it, the test would time out.
    const stream = new ReadableStream<Uint8Array>({
      pull: () => new Promise<void>(() => {}),
    })
    const started = Date.now()
    const response = await app.request(
      new Request('http://localhost/mcp/alice', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(256 * 1024 + 1), authorization: `Bearer ${agent.key}` },
        body: stream,
        duplex: 'half',
      } as RequestInit),
    )
    expect(response.status).toBe(413)
    expect(Date.now() - started).toBeLessThan(1_000)
    // Nobody took a reader on it.
    expect(stream.locked).toBe(false)
  })

  // The installed Zod's record parser, which the SDK runs on `arguments`,
  // leaves out an own "__proto__" key: the catalogue would never see an
  // unknown field there. So such keys are refused at any depth, on both
  // protocol generations, for a tool and for check_call.
  it.each(['2025-era', '2026-07-28'])('arguments with a __proto__, constructor or prototype key are refused (%s)', async (era) => {
    const modern = era === '2026-07-28'
    const meta = modern ? `,"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}` : ''
    const argsWith = (extra: string) => `${ARGS_TEXT.slice(0, -1)},${extra}}`
    const cases: Array<[string, string]> = [
      ['gmail__send_message', argsWith('"__proto__":{"htmlBody":"<b>x</b>"}')],
      ['gmail__send_message', argsWith('"constructor":1')],
      ['gmail__send_message', `{"to":[{"prototype":1}],"subject":"s","body":"b"}`],
      ['gmail__send_message', argsWith('"x":[[{"__proto__":null}]]')],
      ['check_call', '{"id":"00000000-0000-4000-8000-000000000000","__proto__":{}}'],
    ]
    for (const [name, args] of cases) {
      const body = `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"${name}","arguments":${args}${meta}}}`
      const headers: Record<string, string> = modern ? { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name } : {}
      const before = await countCalls(db.pool)
      const answer = await post(app, 'alice', agent.key, body, { headers })
      expect(answer.status).toBe(400)
      expect(answer.body?.error?.code).toBe(-32602)
      expect(answer.body?.error?.message).toContain('__proto__, constructor or prototype')
      expect(await countCalls(db.pool)).toBe(before)
    }
  })

  // Behind the envelope: the handler checks and stores the arguments from our
  // own parse, so even a key that the SDK's copy leaves out reaches the
  // catalogue, which refuses it.
  it('the tools/call handler uses the arguments of our parse, not the SDK\'s copy', async () => {
    const raw = `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"gmail__send_message","arguments":${ARGS_TEXT.slice(0, -1)},"__proto__":{"htmlBody":"<b>x</b>"}}}}`
    const body = JSON.parse(raw) as { params: { name: string; arguments: Record<string, unknown> } }
    const handler = createSdkHandler(deps, fakeRunner(deps), async () => {})
    const request = new Request('http://localhost/mcp/alice', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    })
    const before = await countCalls(db.pool)
    const response = await handler.serve(request, body, {
      agent: { id: agent.id, name: agent.name, profile: 'alice' },
      toolCall: { name: body.params.name, arguments: body.params.arguments },
      deadline: Date.now() + 1_000,
      signal: new AbortController().signal,
    })
    const answer = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } }
    expect(answer.result?.isError).toBe(true)
    expect(answer.result?.content?.[0]?.text).toContain('The arguments were refused')
    expect(await countCalls(db.pool)).toBe(before)
  })

  it('an id that is a float or over 2^53 is refused, also when the double it becomes is a safe integer', async () => {
    for (const id of ['1.5', '9007199254740993', '1e300', 'true', 'null', '{}', '1.0000000000000001', '1e-400', '1.0', '1e0', '-0', '9007199254740992']) {
      const body = `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"gmail__send_message","arguments":${ARGS_TEXT}}}`
      await expectRefusedWithoutCall(body)
    }
  })

  it('the request id in notifications/cancelled is checked on its text too; a fraction inside _meta is not', async () => {
    const headers = { 'mcp-protocol-version': '2025-06-18' }
    for (const requestId of ['1.0000000000000001', '1e-400', '2.5']) {
      const answer = await post(app, 'alice', agent.key, `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":${requestId}}}`, { headers })
      expect(answer.status).toBe(400)
      expect(answer.body?.error?.code).toBe(-32600)
    }
    const fine = await post(app, 'alice', agent.key, '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":3,"_meta":{"x":1.5}}}', { headers })
    expect(fine.status).toBe(202)
  })

  it('invalid UTF-8 is refused, and so is a byte order mark', async () => {
    const text = JSON.stringify(callRequest('gmail__send_message', { ...SEND_ARGS, body: 'MARK' }))
    const [head, tail] = text.split('MARK') as [string, string]
    const encoder = new TextEncoder()
    const invalid = new Uint8Array([...encoder.encode(head), 0xc3, 0x28, ...encoder.encode(tail)])
    expect((await expectRefusedWithoutCall(invalid)).code).toBe(-32700)
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode(JSON.stringify(callRequest('gmail__send_message', SEND_ARGS)))])
    expect((await expectRefusedWithoutCall(bom)).code).toBe(-32700)
  })

  it('a request without an id, a notification with one, a posted response and a missing jsonrpc are refused', async () => {
    const bodies = [
      { jsonrpc: '2.0', method: 'tools/call', params: { name: 'gmail__send_message', arguments: SEND_ARGS } },
      { jsonrpc: '2.0', id: 1, method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 1, result: {} },
      { id: 1, method: 'tools/call', params: { name: 'gmail__send_message', arguments: SEND_ARGS } },
      { jsonrpc: '1.0', id: 1, method: 'tools/call', params: { name: 'gmail__send_message', arguments: SEND_ARGS } },
    ]
    for (const body of bodies) await expectRefusedWithoutCall(JSON.stringify(body))
  })

  it('a body that is not JSON content is refused', async () => {
    const before = await countCalls(db.pool)
    const answer = await post(app, 'alice', agent.key, JSON.stringify(callRequest('gmail__send_message', SEND_ARGS)), {
      headers: { 'content-type': 'text/plain' },
    })
    expect(answer.status).toBe(415)
    expect(await countCalls(db.pool)).toBe(before)
  })

  it('on 2026-07-28 the SDK refuses headers that disagree with the body, before any call is made', async () => {
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }
    const body = JSON.stringify(callRequest('gmail__send_message', SEND_ARGS, { _meta: meta }))
    const good = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'gmail__send_message' }
    const cases: Array<Record<string, string>> = [
      { ...good, 'mcp-name': 'gmail__other' },
      { ...good, 'mcp-method': 'tools/list' },
      { 'mcp-method': 'tools/call', 'mcp-name': 'gmail__send_message' },
      { 'mcp-protocol-version': '2026-07-28', 'mcp-name': 'gmail__send_message' },
      { ...good, 'mcp-protocol-version': '2025-11-25' },
    ]
    for (const headers of cases) {
      const before = await countCalls(db.pool)
      const answer = await post(app, 'alice', agent.key, body, { headers })
      expect(answer.status).toBe(400)
      expect(answer.body?.result).toBeUndefined()
      expect(await countCalls(db.pool)).toBe(before)
    }
    // With headers that agree, the same body is served.
    const served = await post(app, 'alice', agent.key, body, { headers: good })
    expect(served.status).toBe(200)
    expect(served.body?.result?.isError).not.toBe(true)
  })

  it('the protocol\'s own methods are allowed: initialize on 2025-06-18, ping, and the notifications', async () => {
    const init = await post(app, 'alice', agent.key, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } },
    })
    expect(init.status).toBe(200)
    expect((init.body?.result as { protocolVersion?: string } | undefined)?.protocolVersion).toBe('2025-06-18')
    expect((init.body?.result as { capabilities?: unknown } | undefined)?.capabilities).toEqual({ tools: {} })
    const headers = { 'mcp-protocol-version': '2025-06-18' }
    expect((await post(app, 'alice', agent.key, { jsonrpc: '2.0', id: 2, method: 'ping' }, { headers })).body?.result).toEqual({})
    expect((await post(app, 'alice', agent.key, { jsonrpc: '2.0', method: 'notifications/initialized' }, { headers })).status).toBe(202)
    expect((await post(app, 'alice', agent.key, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }, { headers })).status).toBe(202)
  })
})

describe('guarantee 7: only sending by value', () => {
  it('draftId, replyToMessageId, replyThreadId, htmlBody and attachments are refused and make no call', async () => {
    const extras: Record<string, unknown>[] = [
      { draftId: 'r-1' },
      { replyToMessageId: 'm-1' },
      { replyThreadId: 't-1' },
      { htmlBody: '<b>hi</b>' },
      { attachments: [{ filename: 'a.txt', content: 'aGk=' }] },
      { includeSignature: true },
    ]
    for (const extra of extras) {
      const before = await countCalls(db.pool)
      const answer = await post(app, 'alice', agent.key, callRequest('gmail__send_message', { ...SEND_ARGS, ...extra }))
      expect(answer.body?.result?.isError).toBe(true)
      expect(resultText(answer)).toContain('The arguments were refused')
      expect(resultText(answer)).toContain(Object.keys(extra)[0])
      expect(await countCalls(db.pool)).toBe(before)
    }
  })

  it('gmail__reply and gmail__forward are "no such tool", like a made-up name', async () => {
    const texts = new Set<string>()
    for (const name of ['gmail__reply', 'gmail__forward', 'gmail__nothing', 'other__send_message', 'nonsense']) {
      const before = await countCalls(db.pool)
      const answer = await post(app, 'alice', agent.key, callRequest(name, SEND_ARGS))
      expect(answer.body?.result?.isError).toBe(true)
      texts.add(resultText(answer))
      expect(await countCalls(db.pool)).toBe(before)
    }
    expect(texts.size).toBe(1)
    expect([...texts][0]).toContain('There is no such tool')
  })

  it('nothing in tools/list has an output schema', async () => {
    const answer = await post(app, 'alice', agent.key, listRequest())
    const tools = answer.body?.result?.tools ?? []
    expect(tools.length).toBe(2)
    for (const tool of tools) expect(tool.outputSchema).toBeUndefined()
  })
})
