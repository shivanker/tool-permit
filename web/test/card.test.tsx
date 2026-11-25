// Tests of the request card, rendered by React in jsdom. Run with `npm test`.
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, test, vi } from 'vitest'
import type { Action, ToolRequest } from '../src/api.ts'
import { RequestCard } from '../src/RequestCard.tsx'

// Tells React that the tests wrap their updates in `act`.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const unmounts: (() => void)[] = []

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

function render(element: ReactElement): HTMLElement {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => root.render(element))
  unmounts.push(() => act(() => root.unmount()))
  return container
}

function request(id: number, action: Action, more: Partial<ToolRequest> = {}): ToolRequest {
  return {
    id,
    agent: 'inbox-triage',
    server: 'gmail',
    action,
    session: 'session-1',
    status: 'pending',
    reason: null,
    rule: null,
    question: null,
    created: new Date().toISOString(),
    finished: null,
    result: null,
    ...more,
  }
}

function card(req: ToolRequest): HTMLElement {
  return render(<RequestCard request={req} now={Date.now()} onChange={() => {}} />)
}

/** The label and the text of each line of the card, in order. */
function lines(container: HTMLElement): [string, string][] {
  return [...container.querySelectorAll('.arg')].map((line) => [
    line.querySelector('dt')?.textContent ?? '',
    line.querySelector('dd')?.textContent ?? '',
  ])
}

const sendEmail: Action = {
  kind: 'call_tool',
  tool: 'send_email',
  arguments: [
    { key: 'to', kind: 'string', text: 'sam@example.com' },
    { key: 'draft', kind: 'string', text: 'false' },
    { key: 'urgent', kind: 'boolean', text: 'false' },
    { key: 'count', kind: 'number', text: '9007199254740993' },
    { key: 'cc', kind: 'null', text: 'null' },
    { key: 'labels', kind: 'array', text: '["a","b"]' },
    { key: 'subject', kind: 'string', text: '' },
  ],
  input_responses: '{"q1":{"action":"accept"}}',
  request_state: 'state-1',
}

test('a tool call shows the tool, each argument with its type, and the retry fields', () => {
  const container = card(request(1, sendEmail, { question: '{"q1":"Which account?"}' }))
  expect(container.querySelector('.tool')?.textContent).toBe('gmail.send_email')
  expect(container.querySelector('.agent')?.textContent).toBe('inbox-triage')
  expect(container.querySelector('.question')?.textContent).toContain('Which account?')
  expect(lines(container)).toEqual([
    ['to', 'sam@example.com'],
    ['draft', 'false'],
    ['urgent', 'falseboolean'],
    ['count', '9007199254740993number'],
    ['cc', 'nullnull'],
    ['labels', '["a","b"]array'],
    ['subject', 'empty string'],
    [
      'inputResponsesthe agent’s answers to the tool server’s questions (raw JSON)',
      '{"q1":{"action":"accept"}}',
    ],
    ['requestStateopaque text from the tool server', 'state-1'],
  ])
  expect(container.querySelector('.btn.approve')).not.toBeNull()
})

test('a resource read and a prompt request show what they ask for', () => {
  const read = card(
    request(2, { kind: 'read_resource', uri: 'mail://inbox/7', input_responses: null, request_state: null }),
  )
  expect(read.querySelector('.tool')?.textContent).toBe('gmail.read resource')
  expect(lines(read)).toEqual([['uri', 'mail://inbox/7']])

  const prompt = card(
    request(3, {
      kind: 'get_prompt',
      name: 'summary',
      arguments: [{ key: 'tone', kind: 'string', text: 'short' }],
      input_responses: null,
      request_state: null,
    }),
  )
  expect(prompt.querySelector('.tool')?.textContent).toBe('gmail.get prompt summary')
  expect(lines(prompt)).toEqual([
    ['prompt', 'summary'],
    ['tone', 'short'],
  ])
})

test('a message shows its method, id, raw params and every extra', () => {
  const container = card(
    request(4, {
      kind: 'message',
      method: 'tasks/update',
      params: '{"taskId":"t-1"}',
      extras: [
        { place: 'header', name: 'x-extra', value: '1', full_size: null },
        { place: 'header', name: 'cookie', value: '(value not shown)', full_size: null },
        { place: 'meta', name: 'x-key', value: '"v"', full_size: null },
      ],
      id: '7',
      part: null,
      params_size: null,
      id_size: null,
      extras_omitted: 0,
    }),
  )
  expect(container.querySelector('.tool')?.textContent).toBe('gmail.tasks/update')
  expect(lines(container)).toEqual([
    ['method', 'tasks/update'],
    ['JSON-RPC id', '7'],
    ['params (raw JSON)', '{"taskId":"t-1"}'],
    ['unknown header x-extra', '1'],
    ['unknown header cookie', '(value not shown)'],
    ['unknown _meta x-key', '"v"'],
  ])
})

test('a reply and a repeated initialize say what they are', () => {
  const reply = card(
    request(5, { kind: 'message', method: ':reply', params: '{}', extras: [], id: '9', part: 'result', params_size: null, id_size: null, extras_omitted: 0 }),
  )
  expect(reply.querySelector('.tool')?.textContent).toBe('gmail.reply')
  expect(lines(reply)).toContainEqual(['result (raw JSON)', '{}'])

  const again = card(
    request(6, { kind: 'message', method: ':repeat-initialize', params: null, extras: [], id: '1', part: null, params_size: null, id_size: null, extras_omitted: 0 }),
  )
  expect(again.textContent).toContain('calls still waiting in this session run on the new connection')
})

test('a refused request that was shortened says so on its card', () => {
  const rule = 'built-in."*" = "deny"'
  const message = card(
    request(
      15,
      {
        kind: 'message',
        method: 'no/such-method',
        params: 'a'.repeat(4096),
        extras: [],
        id: '1',
        part: null,
        params_size: 1_992_294,
        id_size: null,
        extras_omitted: 0,
      },
      { status: 'denied', rule },
    ),
  )
  expect(lines(message).at(-1)?.[0]).toContain('params (first 4 KiB of 1.9 MiB, raw JSON)')

  const call = card(
    request(
      16,
      {
        kind: 'shortened_call',
        method: 'tools/call',
        name: 'send_email',
        params: '{"arguments":',
        params_size: 1_992_294,
      },
      { status: 'denied', rule },
    ),
  )
  expect(call.querySelector('.tool')?.textContent).toBe('gmail.send_email')
  expect(call.textContent).not.toContain('does not know this kind of request')
  expect(lines(call).at(-1)).toEqual([
    'params (first 13 bytes of 1.9 MiB, raw JSON)a rule refused this, so tool-permit kept only the start',
    '{"arguments":',
  ])
  expect(call.querySelector('button')).toBeNull()
})

test('a request decided by a rule names the rule, and has no buttons', () => {
  const rule = 'agents.inbox-triage."tools/call" = "allow"'
  const container = card(request(7, sendEmail, { status: 'approved', rule }))
  expect(container.querySelector('.reason')?.textContent).toBe(`Decided by rule ${rule}`)
  expect(container.querySelector('button')).toBeNull()

  const denied = card(request(8, sendEmail, { status: 'denied', reason: 'wrong recipient' }))
  expect(denied.querySelector('.reason')?.textContent).toBe('Your reason: wrong recipient')
})

test('a kind of request that this app does not know is shown raw, with a warning', () => {
  const action = { kind: 'future_kind', secret_plan: 'delete everything' } as unknown as Action
  const container = card(request(9, action))
  expect(container.textContent).toContain('This app does not know this kind of request')
  expect(container.textContent).toContain('delete everything')
})

test('text that looks like HTML is shown as text', () => {
  const html = '<img src=x onerror="window.hacked=1"><b>bold</b>'
  const container = card(
    request(10, {
      kind: 'call_tool',
      tool: '<i>tool</i>',
      arguments: [{ key: '<u>key</u>', kind: 'string', text: html }],
      input_responses: null,
      request_state: null,
    }),
  )
  expect(container.querySelector('img, b, i, u')).toBeNull()
  expect(lines(container)).toEqual([['<u>key</u>', html]])
  expect(container.querySelector('.tool')?.textContent).toBe('gmail.<i>tool</i>')
})

function click(element: Element | null) {
  if (!element) throw new Error('nothing to click')
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

test('Approve and Deny act on their own card', async () => {
  const fetch = vi.fn(async () => new Response('{}', { status: 200 }))
  vi.stubGlobal('fetch', fetch)
  const onChange = vi.fn()
  const container = render(
    <>
      <RequestCard request={request(11, sendEmail)} now={Date.now()} onChange={onChange} />
      <RequestCard request={request(12, sendEmail)} now={Date.now()} onChange={onChange} />
    </>,
  )
  const [first, second] = container.querySelectorAll('article')

  await act(async () => click(second.querySelector('.btn.approve')))
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch).toHaveBeenLastCalledWith('/api/requests/12/approve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })

  // Deny opens a form for the reason.
  await act(async () => click(first.querySelector('.btn.deny')))
  const reason = first.querySelector('textarea')
  if (!reason) throw new Error('no reason field')
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  await act(async () => {
    setValue?.call(reason, 'wrong recipient')
    reason.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => click(first.querySelector('button[type=submit]')))
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch).toHaveBeenLastCalledWith('/api/requests/11/deny', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"reason":"wrong recipient"}',
  })
  expect(onChange).toHaveBeenCalledTimes(2)
})

test('a card with a character shown as its code point says what the marks mean', () => {
  const plain = card(request(13, sendEmail))
  expect(plain.textContent).not.toContain('marks a character')

  const lookalike = card(
    request(14, {
      kind: 'call_tool',
      tool: 'send_email',
      arguments: [{ key: 'to', kind: 'string', text: 'boss@p\u0430ypal.com' }],
      input_responses: null,
      request_state: null,
    }),
  )
  expect(lines(lookalike)).toEqual([['to', 'boss@p⟦U+0430⟧ypal.com']])
  expect(lookalike.textContent).toContain('marks a character that is invisible or looks like another')
})
