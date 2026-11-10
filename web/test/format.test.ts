// Tests of the pure display logic. Run with `npm test`: Node strips the types.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Action, Argument, ToolRequest } from '../src/api.ts'
import { fieldsOf, noResult, reveal, shownArgument, target } from '../src/format.ts'

function argument(kind: Argument['kind'], text: string): Argument {
  return { key: 'a', kind, text }
}

test('the string "false" and the boolean false look different', () => {
  const string = shownArgument(argument('string', 'false'))
  const boolean = shownArgument(argument('boolean', 'false'))
  assert.equal(string.text, boolean.text)
  assert.equal(string.tag, null)
  assert.equal(boolean.tag, 'boolean')
})

test('a number that a JavaScript number cannot hold is shown exactly', () => {
  const text = '9007199254740993' // 2^53 + 1
  // This is what the browser would show if it parsed the value.
  assert.notEqual(String(Number(text)), text)
  const shown = shownArgument(argument('number', text))
  assert.equal(shown.text, text)
  assert.equal(shown.tag, 'number')
})

test('every value that is not a string has its type next to it', () => {
  for (const kind of ['number', 'boolean', 'null', 'array', 'object'] as const) {
    assert.equal(shownArgument(argument(kind, 'x')).tag, kind)
  }
})

test('the string "42" and the number 42 look different', () => {
  assert.equal(shownArgument(argument('string', '42')).tag, null)
  assert.equal(shownArgument(argument('number', '42')).tag, 'number')
})

test('an empty string is marked, so it is not mistaken for no value', () => {
  assert.equal(shownArgument(argument('string', '')).tag, 'empty string')
})

test('arguments that are not an object have no name', () => {
  assert.equal(shownArgument({ key: null, kind: 'array', text: '[1]' }).label, '⟦all arguments⟧')
  assert.equal(shownArgument({ key: '', kind: 'string', text: 'x' }).label, '⟦no name⟧')
  assert.equal(shownArgument({ key: 'to', kind: 'string', text: 'x' }).label, 'to')
})

// ---- Every kind of request -------------------------------------------------

function request(action: Action, server: string | null = 'gmail'): ToolRequest {
  return {
    id: 1,
    agent: 'inbox-triage',
    server,
    action,
    session: null,
    status: 'pending',
    reason: null,
    rule: null,
    question: null,
    created: '2026-11-09T10:00:00.000Z',
    finished: null,
    result: null,
  }
}

const NO_RETRY = { input_responses: null, request_state: null }

test('the target names what each kind of request does', () => {
  const tool: Action = { kind: 'call_tool', tool: 'send_email', arguments: [], ...NO_RETRY }
  const read: Action = { kind: 'read_resource', uri: 'mem://a', ...NO_RETRY }
  const prompt: Action = { kind: 'get_prompt', name: 'summarize', arguments: [], ...NO_RETRY }
  const message = (method: string): Action => ({
    kind: 'message',
    method,
    params: null,
    extras: [],
    id: null,
    part: null,
  })
  assert.equal(target(request(tool)), 'gmail.send_email')
  assert.equal(target(request(read)), 'gmail.read resource')
  assert.equal(target(request(prompt)), 'gmail.get prompt summarize')
  assert.equal(target(request(message('tasks/update'), null)), 'tasks/update')
  assert.equal(target(request(message(':reply'), null)), 'reply')
  assert.equal(target(request(message(':stream'), null)), 'open stream')
  assert.equal(target(request(message(':close-session'), null)), 'close session')
  assert.equal(target(request(message(':repeat-initialize'), null)), 'initialize again')
})

test('the target of a kind that the app does not know is that kind', () => {
  const future = { kind: 'something_new' } as unknown as Action
  assert.equal(target(request(future)), 'gmail.something_new')
  assert.deepEqual(fieldsOf(future), [])
})

test('a retry shows the answers and the state, labelled, as text', () => {
  const answers = '{ "q": {"action": "accept", "content": {"n": 18446744073709551617}} }'
  const action: Action = {
    kind: 'call_tool',
    tool: 'send',
    arguments: [{ key: 'to', kind: 'string', text: 'a@example.com' }],
    input_responses: answers,
    request_state: '<b>opaque</b>',
  }
  const fields = fieldsOf(action)
  assert.deepEqual(
    fields.map((field) => field.label),
    ['to', 'inputResponses', 'requestState'],
  )
  // The text goes through as it is: not parsed, and not changed.
  assert.equal(fields[1].text, answers)
  assert.equal(fields[2].text, '<b>opaque</b>')
  assert.ok(fields[1].hint && fields[2].hint)
})

test('a resource read and a prompt show their retry fields too', () => {
  const retry = { input_responses: '{"q":{}}', request_state: 's' }
  const read = fieldsOf({ kind: 'read_resource', uri: 'mem://a', ...retry })
  assert.deepEqual(
    read.map((field) => field.label),
    ['uri', 'inputResponses', 'requestState'],
  )
  const prompt = fieldsOf({
    kind: 'get_prompt',
    name: 'p',
    arguments: [{ key: 'topic', kind: 'string', text: 't' }],
    ...retry,
  })
  assert.deepEqual(
    prompt.map((field) => field.label),
    ['prompt', 'topic', 'inputResponses', 'requestState'],
  )
})

test('a call without arguments or a retry has no lines', () => {
  const action: Action = { kind: 'call_tool', tool: 'ping', arguments: [], ...NO_RETRY }
  assert.deepEqual(fieldsOf(action), [])
})

test('a message shows its method, its raw JSON and its extras, labelled', () => {
  const action: Action = {
    kind: 'message',
    method: 'tasks/update',
    params: '{"taskId":"t-1"}',
    extras: [
      { place: 'header', name: 'x-probe', value: 'hidden' },
      { place: 'meta', name: 'secret', value: '{"a":1}' },
    ],
    id: null,
    part: null,
  }
  assert.deepEqual(
    fieldsOf(action).map(({ label, text }) => [label, text]),
    [
      ['method', 'tasks/update'],
      ['params (raw JSON)', '{"taskId":"t-1"}'],
      ['unknown header x-probe', 'hidden'],
      ['unknown _meta secret', '{"a":1}'],
    ],
  )
})

test('a reply shows its result or error, and says what it is', () => {
  const action: Action = {
    kind: 'message',
    method: ':reply',
    params: '{"action":"accept"}',
    extras: [],
    id: '5',
    part: 'error',
  }
  const fields = fieldsOf(action)
  assert.equal(fields[0].text, ':reply')
  assert.ok(fields[0].hint?.includes('answers a question'))
  assert.equal(fields[1].label, 'JSON-RPC id')
  assert.equal(fields[1].text, '5')
  assert.equal(fields[2].label, 'error (raw JSON)')
})

test('characters that cannot be seen are shown as their code points', () => {
  assert.equal(reveal('pay\u200bpal'), 'pay⟦U+200B⟧pal')
  assert.equal(reveal('a\u202eb'), 'a⟦U+202E⟧b')
  assert.equal(reveal('\u{e0041}'), '⟦U+E0041⟧')
  assert.equal(reveal('tag\ufe0f'), 'tag⟦U+FE0F⟧')
  assert.equal(reveal('line one\nline\ttwo'), 'line one\nline⟦U+0009⟧two')
  assert.equal(reveal('plain text, with ünïcode'), 'plain text, with ünïcode')
})

test('fields and names show invisible characters', () => {
  const action: Action = {
    kind: 'call_tool',
    tool: 'send\u200b_email',
    arguments: [{ key: 'to\u200b', kind: 'string', text: 'a\u202eb' }],
    ...NO_RETRY,
  }
  const [field] = fieldsOf(action)
  assert.equal(field.label, 'to⟦U+200B⟧')
  assert.equal(field.text, 'a⟦U+202E⟧b')
  assert.equal(target(request(action, null)), 'send⟦U+200B⟧_email')
})

test('a request with no result says why, and never that an approved call did nothing', () => {
  const call: Action = {
    kind: 'call_tool',
    tool: 'send_email',
    arguments: [],
    input_responses: null,
    request_state: null,
  }
  const base = request(call, 'gmail')
  assert.equal(noResult({ ...base, status: 'pending' }), 'The call waits for your decision.')
  for (const status of ['denied', 'expired', 'abandoned'] as const) {
    assert.equal(noResult({ ...base, status }), 'The tool did not run.')
  }
  const approved = noResult({ ...base, status: 'approved' })
  assert.match(approved, /^No result recorded\./)
  assert.match(approved, /an error/)
  const message: Action = { kind: 'message', method: 'tasks/update', params: '{}', extras: [], id: '1', part: null }
  assert.match(noResult({ ...request(message, null), status: 'approved' }), /does not see the answer/)
})

/** The pairs that looked the same on the card in a browser (2026-11-09). */
test('values that differ never look the same', () => {
  const pairs: [string, string][] = [
    ['key\tpart', 'key part'],
    ['a\tb', 'a       b'],
    ['sam@example.com  ', 'sam@example.com'],
    ['  sam@example.com', 'sam@example.com'],
    ['note\n', 'note'],
    ['paypal.com', 'p\u0430ypal.com'],
    ['a\u200bb', 'a⟦U+200B⟧b'],
    ['a\u00a0b', 'a b'],
    ['\uff50aypal', 'paypal'],
    ['\u{1d429}aypal', 'paypal'],
  ]
  for (const [one, other] of pairs) {
    assert.notEqual(reveal(one), reveal(other), `${JSON.stringify(one)} and ${JSON.stringify(other)}`)
  }
})

test('look-alike letters are shown in a word with Latin letters or in an address', () => {
  assert.equal(reveal('p\u0430ypal.com'), 'p⟦U+0430⟧ypal.com')
  assert.equal(reveal('boss@p\u0430ypal.com'), 'boss@p⟦U+0430⟧ypal.com')
  // All Cyrillic, but shaped like an address.
  assert.equal(reveal('\u0430\u0440\u0440.\u0441\u043e\u043c'), '⟦U+0430⟧⟦U+0440⟧⟦U+0440⟧.⟦U+0441⟧⟦U+043E⟧⟦U+043C⟧')
  // A Greek omicron in a Latin word.
  assert.equal(reveal('g\u03bfogle'), 'g⟦U+03BF⟧ogle')
})

test('text in other scripts stays readable', () => {
  for (const text of [
    'Привет, мир',
    'кто-то',
    'Γειά σου',
    'नमस्ते दुनिया',
    'こんにちは Gmailアカウント',
    '{"body":"Привет мир"}',
    'ünïcode café',
  ]) {
    assert.equal(reveal(text), text)
  }
})

test('text cannot imitate a marker or a label', () => {
  assert.equal(reveal('⟦U+200B⟧'), '⟦U+27E6⟧U+200B⟦U+27E7⟧')
  const labelled = (key: string) => shownArgument({ key, kind: 'string', text: '' }).label
  assert.notEqual(labelled('⟦no name⟧'), labelled(''))
  assert.notEqual(labelled('(empty name)'), labelled(''))
  assert.notEqual(labelled('key\tpart'), labelled('key part'))
})

test('spaces and line breaks at the edges are shown, and inside they stay', () => {
  assert.equal(reveal(' a b \n'), '⟦U+0020⟧a b⟦U+0020⟧⟦U+000A⟧')
  assert.equal(reveal('line one\nline two'), 'line one\nline two')
  assert.equal(reveal('   '), '⟦U+0020⟧⟦U+0020⟧⟦U+0020⟧')
  assert.equal(reveal(''), '')
})
