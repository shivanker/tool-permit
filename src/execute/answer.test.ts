// The checks of a complete answer of the MCP endpoint, rule by rule: what the
// guard lets the SDK see. test/execute/calls.test.ts and tools.test.ts run
// the same through the fake Google.

import { describe, expect, test } from 'vitest'
import { checkEventStreamAnswer, checkJsonAnswer } from './answer.ts'

const refusal = (id: unknown = 1) => JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params' } })
const success = (id: unknown = 1) => JSON.stringify({ jsonrpc: '2.0', id, result: { content: [] } })
const note = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'x' } })
const event = (data: string) => `event: message\ndata: ${data}\n\n`

const SUCCESS = { ok: true, answer: { kind: 'result', result: { content: [] } } }
const REFUSAL = { ok: true, answer: { kind: 'error', code: -32602 } }
const refused = (problem: string) => ({ ok: false, problem })

describe('a JSON answer', () => {
  test('exactly one response with the sent id is the answer', () => {
    expect(checkJsonAnswer(success(), 1)).toEqual(SUCCESS)
    expect(checkJsonAnswer(refusal(), 1)).toEqual(REFUSAL)
    expect(checkJsonAnswer(success('a'), 'a')).toEqual(SUCCESS)
    expect(checkJsonAnswer(success(9007199254740991), 9007199254740991)).toEqual(SUCCESS)
  })

  test('another id, or the same value as another type, is foreign', () => {
    expect(checkJsonAnswer(success(2), 1)).toEqual(refused('foreign_response'))
    expect(checkJsonAnswer(success('1'), 1)).toEqual(refused('foreign_response'))
    expect(checkJsonAnswer(success(1), '1')).toEqual(refused('foreign_response'))
    expect(checkJsonAnswer(success(null), 1)).toEqual(refused('foreign_response'))
  })

  test('a numeric id counts only as written: not with a fraction, an exponent, a sign or past 2^53', () => {
    for (const id of ['1.0000000000000001', '1.0', '1e0', '10e-1', '-0', '+1', '01']) {
      const text = `{"jsonrpc":"2.0","id":${id},"error":{"code":-32602,"message":"x"}}`
      // '+1' and '01' are not JSON at all.
      expect(checkJsonAnswer(text, 1).ok).toBe(false)
    }
    expect(checkJsonAnswer('{"jsonrpc":"2.0","id":1.0000000000000001,"result":{}}', 1)).toEqual(refused('foreign_response'))
    expect(checkJsonAnswer('{"jsonrpc":"2.0","id":9007199254740993,"result":{}}', 9007199254740992)).toEqual(refused('foreign_response'))
  })

  test('a repeated key anywhere refuses the answer: JSON.parse would keep the last', () => {
    expect(checkJsonAnswer('{"jsonrpc":"2.0","id":2,"id":1,"error":{"code":-32602,"message":"x"}}', 1)).toEqual(refused('bad_response'))
    expect(checkJsonAnswer('{"jsonrpc":"2.0","id":1,"result":{"content":[],"isError":false,"isError":true}}', 1)).toEqual(
      refused('bad_response'),
    )
  })

  test('anything that is not one response is refused', () => {
    expect(checkJsonAnswer('', 1)).toEqual(refused('bad_response'))
    expect(checkJsonAnswer('<html></html>', 1)).toEqual(refused('bad_response'))
    expect(checkJsonAnswer(`[${success()}]`, 1)).toEqual(refused('bad_response'))
    expect(checkJsonAnswer(`${success()} ${success()}`, 1)).toEqual(refused('bad_response'))
    expect(checkJsonAnswer('{"jsonrpc":"2.0","id":1}', 1)).toEqual(refused('bad_response'))
    expect(checkJsonAnswer('{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":1}}', 1)).toEqual(refused('bad_response'))
    expect(checkJsonAnswer('{"id":1,"result":{}}', 1)).toEqual(refused('bad_response'))
    expect(checkJsonAnswer(note, 1)).toEqual(refused('no_answer'))
    expect(checkJsonAnswer('{"jsonrpc":"2.0","id":1,"method":"ping"}', 1)).toEqual(refused('server_request'))
  })
})

describe('an answer as the SDK would read it', () => {
  const withCode = (code: string) => `{"jsonrpc":"2.0","id":1,"error":{"code":${code},"message":"Invalid params"}}`

  test('an error code counts only as written: one that would round to a refusal is not one', () => {
    expect(checkJsonAnswer(withCode('-32602'), 1)).toEqual(REFUSAL)
    for (const code of ['-32602.0000000000000001', '-32602.0', '-3.2602e4', '-32602e0']) {
      expect(checkJsonAnswer(withCode(code), 1).ok, code).toBe(false)
      expect(checkEventStreamAnswer(event(withCode(code)), 1).ok, code).toBe(false)
    }
  })

  test('an error needs an integer code and a message; a result must be an object', () => {
    for (const body of [
      '{"jsonrpc":"2.0","id":1,"error":{"code":"-32602","message":"x"}}',
      '{"jsonrpc":"2.0","id":1,"error":{"code":-32602}}',
      '{"jsonrpc":"2.0","id":1,"error":"refused"}',
      '{"jsonrpc":"2.0","id":1,"result":"sent"}',
      '{"jsonrpc":"2.0","id":1,"result":[]}',
      '{"jsonrpc":"2.0","id":1,"result":null}',
    ]) {
      expect(checkJsonAnswer(body, 1), body).toEqual(refused('bad_response'))
    }
  })

  test('a notification that the SDK would throw away refuses the answer that follows it', () => {
    // The SDK drops a notification whose params are not an object and reads
    // on to the refusal; here the two readers would disagree, so nothing counts.
    for (const params of ['"text"', '5', '[1]', 'null']) {
      const odd = `{"jsonrpc":"2.0","method":"notifications/message","params":${params}}`
      expect(checkEventStreamAnswer(event(odd) + event(refusal()), 1), params).toEqual(refused('bad_event'))
    }
    expect(checkEventStreamAnswer(event('{"jsonrpc":"2.0","method":"notifications/message"}') + event(refusal()), 1)).toEqual(REFUSAL)
  })
})

describe('an event stream', () => {
  test('one response with the sent id, among notifications, is the answer', () => {
    expect(checkEventStreamAnswer(event(success()), 1)).toEqual(SUCCESS)
    expect(checkEventStreamAnswer(event(note) + event(refusal()) + event(note), 1)).toEqual(REFUSAL)
  })

  test('the grammar: CRLF, data over several lines, comments, no event type, id and retry', () => {
    expect(checkEventStreamAnswer(`event: message\r\ndata: ${success()}\r\n\r\n`, 1)).toEqual(SUCCESS)
    expect(checkEventStreamAnswer(`data: {"jsonrpc":"2.0",\ndata: "id":1,\ndata:"result":{"content":[]}}\n\n`, 1)).toEqual(SUCCESS)
    expect(checkEventStreamAnswer(`: keep-alive\n\n:\ndata: ${success()}\n: inside\n\n: after\n`, 1)).toEqual(SUCCESS)
    expect(checkEventStreamAnswer(`id: 7\nretry: 1000\nevent:\ndata: ${success()}\n\n`, 1)).toEqual(SUCCESS)
  })

  test('an event of another type is skipped, as the SDK skips it; so is an event with empty data', () => {
    expect(checkEventStreamAnswer(`event: other\ndata: ${refusal()}\n\n${event(success())}`, 1)).toEqual(SUCCESS)
    expect(checkEventStreamAnswer(`event: other\ndata: not json\n\ndata:\n\n${event(success())}`, 1)).toEqual(SUCCESS)
  })

  test('a stream that does not end at an event boundary is refused, whatever came before', () => {
    // The unfinished event a parser drops when the body ends.
    expect(checkEventStreamAnswer(`${event(refusal())}event: message\ndata: ${success()}\n`, 1)).toEqual(refused('stream_broken'))
    expect(checkEventStreamAnswer(`${event(success())}data: x\n`, 1)).toEqual(refused('stream_broken'))
    expect(checkEventStreamAnswer(`${event(success())}event: message\n`, 1)).toEqual(refused('stream_broken'))
    expect(checkEventStreamAnswer(`${event(success())}id: 3\n`, 1)).toEqual(refused('stream_broken'))
    // A last line without its line ending.
    expect(checkEventStreamAnswer(`${event(success())}data: x`, 1)).toEqual(refused('stream_broken'))
    expect(checkEventStreamAnswer(`${event(success())}:`, 1)).toEqual(refused('stream_broken'))
    expect(checkEventStreamAnswer(`event: message\ndata: ${success()}\n`, 1)).toEqual(refused('stream_broken'))
  })

  test('a second response, another id, or a request from the server refuses the answer', () => {
    expect(checkEventStreamAnswer(event(refusal()) + event(success()), 1)).toEqual(refused('foreign_response'))
    expect(checkEventStreamAnswer(event(success()) + event(success()), 1)).toEqual(refused('foreign_response'))
    expect(checkEventStreamAnswer(event(refusal(1001)) + event(success()), 1)).toEqual(refused('foreign_response'))
    expect(checkEventStreamAnswer(event(success('1')), 1)).toEqual(refused('foreign_response'))
    expect(checkEventStreamAnswer(event('{"jsonrpc":"2.0","id":1.0000000000000001,"result":{}}'), 1)).toEqual(refused('foreign_response'))
    expect(checkEventStreamAnswer(event('{"jsonrpc":"2.0","id":5,"method":"elicitation/create","params":{}}') + event(success()), 1)).toEqual(
      refused('server_request'),
    )
  })

  test('data that does not read, or a line we do not handle, refuses the answer', () => {
    expect(checkEventStreamAnswer(event('{"jsonrpc":"2.0","id":') + event(success()), 1)).toEqual(refused('bad_event'))
    expect(checkEventStreamAnswer(event(success()) + event('{"jsonrpc":"2.0","id":'), 1)).toEqual(refused('bad_event'))
    expect(checkEventStreamAnswer(event('{"jsonrpc":"2.0","id":1,"id":1,"result":{}}'), 1)).toEqual(refused('bad_event'))
    // Two empty data lines are data "\n", which the SDK would try to read.
    expect(checkEventStreamAnswer(`data:\ndata:\n\n${event(success())}`, 1)).toEqual(refused('bad_event'))
    // A lone CR (a line ending SSE allows; we do not).
    expect(checkEventStreamAnswer(`data: ${success()}\r\r\n`, 1)).toEqual(refused('bad_event'))
    expect(checkEventStreamAnswer(`data: ${success()}\n\rdata: x\n\n`, 1)).toEqual(refused('bad_event'))
    // A field we do not know, and a retry that is not a number.
    expect(checkEventStreamAnswer(`Data: x\n\n${event(success())}`, 1)).toEqual(refused('bad_event'))
    expect(checkEventStreamAnswer(`retry: soon\n${event(success())}`, 1)).toEqual(refused('bad_event'))
  })

  test('a stream without a response has no answer', () => {
    expect(checkEventStreamAnswer('', 1)).toEqual(refused('no_answer'))
    expect(checkEventStreamAnswer(': nothing\n\n', 1)).toEqual(refused('no_answer'))
    expect(checkEventStreamAnswer(event(note), 1)).toEqual(refused('no_answer'))
  })
})
