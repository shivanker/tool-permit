// Tests of the call card and its decisions, rendered by React in jsdom with
// a fake `fetch`. Run with `npm test`.
import { describe, expect, test } from 'vitest'
import type { CallDetail, CallStatus } from '../src/api.ts'
import { CallRows } from '../src/CallList.tsx'
import { CallView } from '../src/CallView.tsx'
import { button, buttons, click, fakeApi, flush, render, sampleCall, sampleRequest, signedIn, type } from './helpers.tsx'

const path = (call: CallDetail) => `/api/calls/${call.id}`

async function showCard(call: CallDetail, routes: Parameters<typeof fakeApi>[0] = {}) {
  const log = fakeApi({ [`GET ${path(call)}`]: { body: call }, ...routes })
  const view = render(signedIn(<CallView id={call.id} now={Date.now()} />))
  await flush()
  return { ...view, log }
}

/** The label and the text of each line of the card, in order. */
function lines(container: HTMLElement): [string, string][] {
  return [...container.querySelectorAll('.arg')].map((line) => [
    line.querySelector('dt')?.firstChild?.textContent ?? '',
    line.querySelector('dd')?.textContent ?? '',
  ])
}

// ---- Guarantee 20: the card shows every field, marked, as text --------------

describe('guarantee 20: the mail card', () => {
  test('shows every field that will be sent, including Cc, Bcc and the whole body', async () => {
    const body = 'Line one\n\n' + 'x'.repeat(5000) + '\nThe very last line.'
    const call = sampleCall({
      arguments: {
        to: ['alex@example.org', 'lee@example.org'],
        cc: ['kim@example.org'],
        bcc: ['hidden@elsewhere.example'],
        subject: 'Quarterly numbers',
        body,
      },
    })
    const { container } = await showCard(call)
    expect(lines(container)).toEqual([
      ['Agent', 'laptop-claude'],
      ['From', 'sam@example.com'],
      ['To', 'alex@example.orglee@example.org'],
      ['Cc', 'kim@example.org'],
      ['Bcc', 'hidden@elsewhere.example'],
      ['Subject', 'Quarterly numbers'],
      ['Body', body],
    ])
    // Each address on its own line, and the body with its line breaks, in full.
    expect([...container.querySelectorAll('.addr')].map((a) => a.textContent)).toEqual([
      'alex@example.org',
      'lee@example.org',
      'kim@example.org',
      'hidden@elsewhere.example',
    ])
    expect(container.querySelector('.body')?.textContent).toBe(body)
    // Nothing is folded away behind a "more".
    expect(container.querySelector('details')).toBeNull()
    expect(container.textContent).not.toMatch(/show more|more…/i)
  })

  test('says "none" for an empty Cc and Bcc, in a style agent text cannot take', async () => {
    const call = sampleCall({ arguments: { to: ['a@example.org'], subject: 's', body: 'b' } })
    const { container } = await showCard(call)
    const [cc, bcc] = lines(container).slice(3, 5)
    expect(cc).toEqual(['Cc', 'none'])
    expect(bcc).toEqual(['Bcc', 'none'])
    expect(container.querySelectorAll('.arg .none')).toHaveLength(2)
  })

  test('text that looks like HTML stays text', async () => {
    const html = '<img src=x onerror="alert(1)"><b>bold</b><a href="https://evil.example">link</a>'
    const call = sampleCall({
      agent: '<i>agent</i>',
      arguments: { to: ['a@example.org'], subject: '<script>alert(1)</script>', body: html },
    })
    const { container } = await showCard(call)
    expect(container.querySelector('img, b, a[href^="https://evil"], script, i')).toBeNull()
    expect(container.querySelector('.body')?.textContent).toBe(html)
    expect(container.textContent).toContain('<script>alert(1)</script>')
    expect(container.textContent).toContain('<i>agent</i>')
  })

  test('marks look-alike and invisible characters in an address, the subject and the body, and explains the marks', async () => {
    const call = sampleCall({
      arguments: {
        to: ['boss@pаypal.com'], // a Cyrillic а
        cc: ['kim@example.org​'], // a zero-width space
        subject: 'Invoice ‮pdf.exe', // a right-to-left override
        body: 'Pay to account 1', // a no-break space
      },
    })
    const { container } = await showCard(call)
    const text = Object.fromEntries(lines(container))
    expect(text.To).toBe('boss@p⟦U+0430⟧ypal.com')
    expect(text.Cc).toBe('kim@example.org⟦U+200B⟧')
    expect(text.Subject).toBe('Invoice ⟦U+202E⟧pdf.exe')
    expect(text.Body).toBe('Pay to⟦U+00A0⟧account 1')
    expect(container.querySelector('.marks')?.textContent).toMatch(/invisible or looks like another/)
  })

  test('marks the sending account and the agent too', async () => {
    const call = sampleCall({ account: 'sаm@example.com', agent: 'agent​' })
    const { container } = await showCard(call)
    const text = Object.fromEntries(lines(container))
    expect(text.From).toBe('s⟦U+0430⟧m@example.com')
    expect(text.Agent).toBe('agent⟦U+200B⟧')
    expect(container.querySelector('.marks')).not.toBeNull()
  })

  test('explains no marks when there are none', async () => {
    const { container } = await showCard(sampleCall())
    expect(container.querySelector('.marks')).toBeNull()
  })

  test('arguments of an unexpected shape are shown raw, with a warning', async () => {
    const call = sampleCall({
      arguments: { to: ['a@example.org'], subject: 's', body: 'b', htmlBody: '<b>hidden?</b>' },
    })
    const { container } = await showCard(call)
    expect(container.textContent).toMatch(/do not have the shape this app expects/)
    const raw = container.querySelector('pre.args-raw')?.textContent ?? ''
    expect(raw).toContain('"htmlBody": "<b>hidden?</b>"')
    expect(raw).toContain('"to"')
    expect(container.querySelector('b')?.textContent).not.toBe('hidden?')
    // It can still be decided: hiding it would be worse than showing it raw.
    expect(button(container, 'Approve')).toBeDefined()
  })

  test('raw arguments are marked too', async () => {
    const call = sampleCall({ arguments: { to: 'pаypal.com' } })
    const { container } = await showCard(call)
    expect(container.querySelector('pre.args-raw')?.textContent).toContain('p⟦U+0430⟧ypal.com')
    expect(container.querySelector('.marks')).not.toBeNull()
  })

  test('a card of a kind this app does not know is shown raw', async () => {
    const call = sampleCall({ card: 'calendar' as 'mail' })
    const { container } = await showCard(call)
    expect(container.textContent).toMatch(/do not have the shape/)
  })
})

describe('guarantees 20 and 33: the request card', () => {
  test('shows the agent, the connection, its label, and every part of the request', async () => {
    const call = sampleRequest({}, {
      method: 'PATCH',
      query: 'state=open&labels=bug%2Cp1&page=2',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: '{"labels":["a","b"],"title":"Broken build"}',
    })
    const { container } = await showCard(call)
    expect(lines(container)).toEqual([
      ['Agent', 'group-bot'],
      ['Connection', 'github'],
      ['Account', 'bot, o/r only'],
      ['Method', 'PATCH'],
      ['Host', 'api.github.com'],
      ['Path', '/repos/o/r/issues'],
      ['Query', 'state=openlabels=bug,p1sent as labels=bug%2Cp1page=2'],
      ['Headers', 'accept: application/jsoncontent-type: application/json'],
      ['Body', '{\n  "labels": [\n    "a",\n    "b"\n  ],\n  "title": "Broken build"\n}'],
    ])
    // One pair, and one header, on a line; the sent text only where it differs.
    expect([...container.querySelectorAll('.addr')].map((line) => line.firstChild?.textContent)).toEqual([
      'state=open',
      'labels=bug,p1',
      'page=2',
      'accept: application/json',
      'content-type: application/json',
    ])
    expect(container.querySelectorAll('.addr .hint')).toHaveLength(1)
    expect(container.querySelector('details, .marks')).toBeNull()
    expect(buttons(container)).toEqual(['Approve', 'Deny…'])
  })

  test('says what is not there, in a style agent text cannot take', async () => {
    const { container } = await showCard(sampleRequest({ account: null }, { method: 'GET', headers: {}, body: null }))
    const text = Object.fromEntries(lines(container))
    expect(text).toMatchObject({ Account: 'no label', Query: 'none', Headers: 'none', Body: 'none' })
    expect(container.querySelectorAll('.arg .none')).toHaveLength(4)
  })

  test('a form body, and a body that only looks like JSON, are shown as they are sent', async () => {
    for (const body of ['Action=ListUsers&Path=%2Fteam%2F', '1e3']) {
      const { container } = await showCard(sampleRequest({}, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }))
      expect(container.querySelector('.body')?.textContent).toBe(body)
    }
  })

  test('text that looks like HTML or a link stays text, in the request and in the answer', async () => {
    const html = '<img src=x onerror="alert(1)"><a href="https://evil.example">link</a> [md](https://evil.example)'
    const call = sampleRequest(
      { status: 'succeeded', httpStatus: 200, result: { content: [{ type: 'text', text: `HTTP 200\n\n${html}` }] } },
      { query: `q=${encodeURIComponent(html)}`, body: JSON.stringify({ html }) },
    )
    const { container } = await showCard(call)
    expect(container.querySelector('img, script, a')).toBeNull()
    expect(Object.fromEntries(lines(container)).Query).toContain(`q=${html}`)
    expect(container.querySelector('.body')?.textContent).toBe(JSON.stringify({ html }, null, 2))
    expect(container.querySelector('.answer')?.textContent).toBe(`HTTP 200\n\n${html}`)
  })

  test('marks look-alike and invisible characters, also behind an escape, and a line break that would look like another pair', async () => {
    const call = sampleRequest(
      {},
      { query: `to=${encodeURIComponent('p\u0430ypal.com')}&q=${encodeURIComponent('x\ndelete=no')}`, body: JSON.stringify({ name: 'a\u200bb' }) },
    )
    const { container } = await showCard(call)
    const pairs = [...container.querySelectorAll('.addr')].map((line) => line.firstChild?.textContent)
    expect(pairs.slice(0, 2)).toEqual(['to=p⟦U+0430⟧ypal.com', 'q=x⟦U+000A⟧delete=no'])
    expect(container.querySelector('.body')?.textContent).toContain('a⟦U+200B⟧b')
    expect(container.querySelector('.marks')).not.toBeNull()
  })

  test('explains the marks when the only one is a line break in the query', async () => {
    const { container } = await showCard(sampleRequest({}, { query: 'q=x%0Ay' }))
    expect(container.querySelector('.marks')).not.toBeNull()
  })

  test('an escape that is not UTF-8 is shown as it is sent', async () => {
    const { container } = await showCard(sampleRequest({}, { query: 'q=%FF' }))
    expect(Object.fromEntries(lines(container)).Query).toBe('q=%FF')
  })

  test('a request with a part this app does not know is shown raw, with a warning', async () => {
    for (const request of [{ trailer: 'x' }, { headers: { accept: 5 } }, { headers: ['x'] }, { body: undefined }]) {
      const { container } = await showCard(sampleRequest({}, request))
      expect(container.textContent).toMatch(/do not have the shape this app expects/)
    }
  })

  test.each([
    [204, 'ok', 'b-green'],
    [302, '', 'b-amber'],
    [403, 'bad', 'b-red'],
    [500, 'bad', 'b-red'],
  ])('guarantee 37: an answer of %i is shown first, and only a 2xx looks like a success', async (httpStatus, look, color) => {
    const text = `HTTP ${httpStatus}\ncontent-type: text/plain\n\nthe answer`
    const { container } = await showCard(sampleRequest({ status: 'succeeded', httpStatus, result: { content: [{ type: 'text', text }] } }))
    const outcome = container.querySelector('.outcome')!
    expect(outcome.firstElementChild?.textContent).toBe(`HTTP ${httpStatus}`)
    expect(outcome.classList.contains('ok')).toBe(look === 'ok')
    expect(outcome.classList.contains('bad')).toBe(look === 'bad')
    expect(outcome.querySelector('.answer')?.textContent).toBe(text)
    const badge = container.querySelector('.head .badge')!
    expect([badge.textContent, badge.classList.contains(color)]).toEqual([`HTTP ${httpStatus}`, true])
  })

  test('an answer that is no longer kept claims no success', async () => {
    const { container } = await showCard(sampleRequest({ status: 'succeeded', resultExpired: true }))
    expect(container.querySelector('.outcome')?.textContent).toMatch(/Sent\..*The answer is no longer kept/)
    expect(container.querySelector('.ok, .b-green')).toBeNull()
  })

  test('an uncertain request sends the owner to the service, not to a Sent folder', async () => {
    const { container } = await showCard(sampleRequest({ status: 'unknown', error: 'timeout' }))
    const alert = container.querySelector('[role="alert"].warn')
    expect(alert?.textContent).toMatch(/may have been sent.*timeout.*Check at the service whether it happened/)
    expect(container.textContent).not.toContain('Sent folder')
  })

  test('the lists show method, host and path, and the status once there is one', () => {
    const { container } = render(
      <CallRows
        now={Date.now()}
        calls={[
          sampleRequest({ id: 'r1' }),
          sampleRequest({ id: 'r2', status: 'succeeded', httpStatus: 403 }),
          sampleRequest({ id: 'r3', status: 'denied', decidedBy: 'rule', request: null }),
          sampleCall({ id: 'm1' }),
        ]}
      />,
    )
    const rows = [...container.querySelectorAll('li')].map((row) => [row.querySelector('a')?.textContent, row.querySelector('.badge')?.textContent])
    expect(rows).toEqual([
      ['github · POST api.github.com/repos/o/r/issues', 'waiting'],
      ['github · POST api.github.com/repos/o/r/issues', 'HTTP 403'],
      ['github · request', 'denied'],
      ['gmail · send_message', 'waiting'],
    ])
  })
})

// ---- Decisions ------------------------------------------------------------

describe('decisions', () => {
  test('Approve sends the binding hash of the card that was shown', async () => {
    const call = sampleCall({ bindingHash: 'b'.repeat(64) })
    const approved = { ...call, status: 'succeeded' as const, finishedAt: new Date().toISOString() }
    const { container, log } = await showCard(call, {
      [`POST ${path(call)}/approve`]: { body: approved },
    })
    await click(button(container, 'Approve'))
    const sent = log.find((r) => r.method === 'POST')
    expect(sent).toEqual({
      method: 'POST',
      path: `${path(call)}/approve`,
      body: { bindingHash: 'b'.repeat(64) },
      contentType: 'application/json',
    })
    expect(container.textContent).toContain('Sent.')
  })

  test('Deny sends the reason', async () => {
    const call = sampleCall()
    const denied = { ...call, status: 'denied' as const, decidedBy: 'owner' as const, denyReason: 'not now' }
    const { container, log } = await showCard(call, { [`POST ${path(call)}/deny`]: { body: denied } })
    await click(button(container, 'Deny…'))
    await type(container.querySelector('textarea'), 'not now')
    await click(button(container, 'Deny'))
    expect(log.filter((r) => r.method === 'POST')).toEqual([
      { method: 'POST', path: `${path(call)}/deny`, body: { reason: 'not now' }, contentType: 'application/json' },
    ])
    expect(container.textContent).toContain('Reason: not now')
  })

  test('each card acts on its own call', async () => {
    const one = sampleCall({ id: '11111111-0000-4000-8000-000000000001', bindingHash: '1'.repeat(64) })
    const two = sampleCall({ id: '22222222-0000-4000-8000-000000000002', bindingHash: '2'.repeat(64) })
    const log = fakeApi({
      [`GET ${path(one)}`]: { body: one },
      [`GET ${path(two)}`]: { body: two },
      [`POST ${path(two)}/approve`]: { body: { ...two, status: 'succeeded' } },
      [`POST ${path(one)}/deny`]: { body: { ...one, status: 'denied' } },
    })
    const first = render(signedIn(<CallView id={one.id} now={Date.now()} />)).container
    const second = render(signedIn(<CallView id={two.id} now={Date.now()} />)).container
    await flush()
    await click(button(second, 'Approve'))
    await click(button(first, 'Deny…'))
    await click(button(first, 'Deny'))
    expect(log.filter((r) => r.method === 'POST').map((r) => [r.path, r.body])).toEqual([
      [`${path(two)}/approve`, { bindingHash: '2'.repeat(64) }],
      [`${path(one)}/deny`, {}],
    ])
  })

  test('"No agent is waiting" and "Send now" appear exactly when no agent is waiting', async () => {
    const waiting = await showCard(sampleCall({ agentWaiting: true }))
    expect(waiting.container.textContent).not.toMatch(/No agent is waiting/)
    expect(buttons(waiting.container)).toEqual(['Approve', 'Deny…'])
    waiting.unmount()

    const gone = await showCard(sampleCall({ agentWaiting: false }))
    expect(gone.container.textContent).toMatch(/No agent is waiting/)
    expect(buttons(gone.container)).toEqual(['Send now', 'Deny…'])
  })

  test('an approved call that did not start offers "Send now", with the binding hash', async () => {
    const call = sampleCall({ status: 'approved', agentWaiting: true })
    const { container, log } = await showCard(call, {
      [`POST ${path(call)}/approve`]: { body: { ...call, status: 'succeeded' } },
    })
    expect(container.textContent).toContain('Approved, not sent')
    expect(container.textContent).not.toMatch(/No agent is waiting/)
    expect(buttons(container)).toEqual(['Send now'])
    await click(button(container, 'Send now'))
    expect(log.find((r) => r.method === 'POST')?.body).toEqual({ bindingHash: call.bindingHash })
  })

  test('a 409 loads the card again and says that it had changed', async () => {
    const call = sampleCall()
    let loads = 0
    const now = { ...call, status: 'expired' as const, finishedAt: new Date().toISOString() }
    const { container, log } = await showCard(call, {
      [`GET ${path(call)}`]: () => ({ body: loads++ === 0 ? call : now }),
      [`POST ${path(call)}/approve`]: { status: 409, body: { error: 'the call changed' } },
    })
    await click(button(container, 'Approve'))
    expect(log.filter((r) => r.method === 'GET')).toHaveLength(2)
    expect(container.textContent).toMatch(/had changed, so it was loaded again/)
    expect(container.textContent).toContain('Expired.')
    expect(button(container, 'Approve')).toBeUndefined()
  })

  test('an approval can answer with Google’s form on the same screen', async () => {
    const call = sampleCall()
    const asking = {
      ...call,
      status: 'needs_confirmation' as const,
      confirmation: { id: 'conf-1', message: 'Send to alex@example.org?', question: 'Allow?', allowLabel: 'Allow once', round: 1 },
    }
    const { container } = await showCard(call, { [`POST ${path(call)}/approve`]: { body: asking } })
    await click(button(container, 'Approve'))
    expect(container.querySelector('.confirm')?.textContent).toContain('Send to alex@example.org?')
  })
})

// ---- Google's confirmation form ----------------------------------------------

describe("Google's confirmation form", () => {
  const message =
    '# Heading\n**bold** [click](https://evil.example) <a href="https://evil.example">here</a> <img src=x onerror=alert(1)>'
  const asking = (more: Partial<CallDetail> = {}) =>
    sampleCall({
      status: 'needs_confirmation',
      decidedBy: 'owner',
      confirmation: {
        id: 'conf-7',
        message,
        question: 'Do you want to send this email?',
        allowLabel: 'Allow this time',
        round: 1,
      },
      ...more,
    })

  test('shows the message as plain text, even when it holds Markdown or HTML', async () => {
    const { container } = await showCard(asking())
    const form = container.querySelector('.confirm')!
    expect(form.querySelector('pre')?.textContent).toBe(message)
    expect(form.querySelector('a, img, h1, strong, b')).toBeNull()
    expect(form.textContent).toContain('Do you want to send this email?')
  })

  test('has only two buttons and no other control', async () => {
    const { container } = await showCard(asking())
    expect(buttons(container)).toEqual(['Allow this time', "Don't allow"])
    // Nothing on the page could pick another choice: no inputs, selects or links.
    expect(container.querySelectorAll('input, select, textarea, a')).toHaveLength(0)
  })

  test('Allow sends ALLOW_ONCE with the confirmation id', async () => {
    const call = asking()
    const { container, log } = await showCard(call, {
      [`POST ${path(call)}/confirm`]: { body: { ...call, status: 'succeeded', confirmation: null } },
    })
    await click(button(container, 'Allow this time'))
    expect(log.filter((r) => r.method === 'POST')).toEqual([
      {
        method: 'POST',
        path: `${path(call)}/confirm`,
        body: { confirmationId: 'conf-7', choice: 'ALLOW_ONCE' },
        contentType: 'application/json',
      },
    ])
  })

  test("Don't allow sends a denial that names the form, and no choice", async () => {
    const call = asking()
    const { container, log } = await showCard(call, {
      [`POST ${path(call)}/deny`]: { body: { ...call, status: 'denied', confirmation: null } },
    })
    await click(button(container, "Don't allow"))
    expect(log.filter((r) => r.method === 'POST').map((r) => [r.path, r.body])).toEqual([
      [`${path(call)}/deny`, { confirmationId: 'conf-7' }],
    ])
  })

  test('the label of the allow button cannot change what is sent', async () => {
    const call = asking()
    call.confirmation!.allowLabel = 'ALLOW_TOOL_ALWAYS'
    const { container, log } = await showCard(call, {
      [`POST ${path(call)}/confirm`]: { body: { ...call, status: 'succeeded' } },
    })
    await click(button(container, 'ALLOW_TOOL_ALWAYS'))
    expect(log.find((r) => r.method === 'POST')?.body).toEqual({ confirmationId: 'conf-7', choice: 'ALLOW_ONCE' })
  })
})

// ---- Final states ----------------------------------------------------------

describe('final states', () => {
  const ended = (status: CallStatus, more: Partial<CallDetail> = {}) =>
    sampleCall({ status, finishedAt: new Date().toISOString(), ...more })

  const cases: [string, CallDetail, RegExp[]][] = [
    [
      'sent, with the result',
      ended('succeeded', { result: { content: [{ type: 'text', text: 'Message id 18c2' }] } }),
      [/Sent\./, /Message id 18c2/],
    ],
    ['sent, result no longer kept', ended('succeeded', { resultExpired: true }), [/Sent\./, /result is no longer kept/]],
    ['denied, with the reason', ended('denied', { decidedBy: 'owner', denyReason: 'wrong person' }), [/Denied/, /Reason: wrong person/]],
    ['denied by a rule', ended('denied', { decidedBy: 'rule' }), [/Denied by a rule/]],
    ['expired', ended('expired'), [/Expired\./, /not sent/]],
    ['failed', ended('failed', { error: 'recheck:grant' }), [/Not sent/, /recheck:grant/, /sure that it was not sent/]],
    [
      'unknown',
      ended('unknown', { error: 'timeout' }),
      [/may have been sent/, /timeout/, /Check the Sent folder of sam@example.com/, /will not retry/],
    ],
  ]

  for (const [name, call, expected] of cases) {
    test(`${name}: shows its message and no decision`, async () => {
      const { container } = await showCard(call)
      for (const pattern of expected) expect(container.textContent).toMatch(pattern)
      expect(buttons(container).filter((b) => /Approve|Send now|Deny/.test(b))).toEqual([])
    })
  }

  test('unknown is a warning that stands out', async () => {
    const { container } = await showCard(ended('unknown'))
    expect(container.querySelector('[role="alert"].warn')).not.toBeNull()
  })
})
