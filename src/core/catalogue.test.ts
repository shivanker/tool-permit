import { describe, expect, it } from 'vitest'
import { catalogueKind, catalogueTool, exposedToolName, splitToolName } from './catalogue.ts'

const gmail = catalogueKind('gmail', { testGoogleBaseUrl: null })!
const send = catalogueTool(gmail, 'send_message')!
const good = { to: ['a@example.com'], subject: 'Hi', body: 'Hello' }

describe('the catalogue', () => {
  it('has Gmail at Google\'s endpoint with the send-only scope', () => {
    expect(gmail.url).toBe('https://gmailmcp.googleapis.com/mcp/v1')
    expect(gmail.scopes).toEqual(['https://www.googleapis.com/auth/gmail.send', 'openid', 'email'])
    expect(catalogueKind('drive', { testGoogleBaseUrl: null })).toBeNull()
  })

  it('points at the fake Google in tests', () => {
    expect(catalogueKind('gmail', { testGoogleBaseUrl: 'http://127.0.0.1:9' })!.url).toBe('http://127.0.0.1:9/mcp/v1')
  })

  it('has send_message, and no reply or forward', () => {
    expect(gmail.tools.map((item) => item.name)).toEqual(['send_message'])
    expect(catalogueTool(gmail, 'reply')).toBeNull()
    expect(catalogueTool(gmail, 'forward')).toBeNull()
  })
})

describe('send_message', () => {
  it('accepts a message by value', () => {
    expect(send.parse(good)).toEqual({ ok: true, value: good })
    expect(send.parse({ ...good, cc: ['b@example.com'], bcc: [] }).ok).toBe(true)
  })

  it.each([
    ['a draft id', { draftId: 'r-1' }],
    ['a reply-to message id', { replyToMessageId: 'm-1' }],
    ['a reply thread id', { replyThreadId: 't-1' }],
    ['an HTML body', { htmlBody: '<b>hi</b>' }],
    ['an attachment', { attachments: [{ filename: 'a.txt', content: 'aGk=' }] }],
    ['a signature switch', { includeSignature: true }],
    ['any other field', { priority: 'high' }],
  ])('refuses %s', (_name, extra) => {
    expect(send.parse({ ...good, ...extra }).ok).toBe(false)
  })

  it.each([
    ['no recipient', { to: [] }],
    ['a display name', { to: ['Ann <a@example.com>'] }],
    ['two addresses in one string', { to: ['a@example.com, b@example.com'] }],
    ['an address with a space', { to: ['a @example.com'] }],
    ['an address with a line break', { to: ['a@example.com\nBcc: c@example.com'] }],
    ['a recipient that is not text', { to: [1] }],
    ['a subject with a line break', { subject: 'Hi\r\nBcc: c@example.com' }],
    ['no subject', { subject: undefined }],
    ['a body that is not text', { body: { text: 'hi' } }],
    ['a body over 200 KiB', { body: 'x'.repeat(200 * 1024 + 1) }],
    ['over 100 recipients in total', { to: Array(60).fill('a@example.com'), cc: Array(41).fill('b@example.com') }],
  ])('refuses %s', (_name, change) => {
    expect(send.parse({ ...good, ...change }).ok).toBe(false)
  })

  it.each(['a.b@example.com', 'a+tag@sub.example.co.uk', 'x@a-b.example', `${'a'.repeat(64)}@${'b'.repeat(185)}.com`])(
    'accepts the plain address %s',
    (to) => {
      expect(send.parse({ ...good, to: [to] }).ok).toBe(true)
    },
  )

  it.each([
    ['no dot in the domain', 'a@example'],
    ['an empty domain label', 'a@example..com'],
    ['a domain that starts with a dot', 'a@.example.com'],
    ['a domain that ends with a dot', 'a@example.com.'],
    ['no local part', '@example.com'],
    ['two @', 'a@b@example.com'],
    ['two @ in a row', 'a@@example.com'],
    ['a quoted local part', '"a b"@example.com'],
    ['over 254 characters', `${'a'.repeat(64)}@${'b'.repeat(186)}.com`],
  ])('refuses an address with %s', (_name, to) => {
    expect(send.parse({ ...good, to: [to] }).ok).toBe(false)
  })

  // The check runs on the one thread that serves everyone, so its time must
  // grow with the length, not faster. The cases are those that made the old
  // expression try every split of the domain: with 100 of them, as many as a
  // 256 KiB body holds, it took seconds.
  it.each([
    ['dots, then an @', (n: number) => `a@${'.'.repeat(n)}@`],
    ['dots, then a space', (n: number) => `a@b${'.'.repeat(n)} `],
    ['labels, then a space', (n: number) => `a@${'b.'.repeat(n / 2)} `],
  ])('refuses long malformed addresses in a few milliseconds: %s', (_name, make) => {
    const many = Array.from({ length: 100 }, () => make(2_600))
    const one = make(250 * 1024)
    for (const to of [many, [one], many.slice(0, 1).map((item) => item.slice(0, 254))]) {
      const started = performance.now()
      expect(send.parse({ ...good, to }).ok).toBe(false)
      expect(performance.now() - started).toBeLessThan(50)
    }
  })

  it('refuses arguments that are not an object', () => {
    expect(send.parse(null).ok).toBe(false)
    expect(send.parse([good]).ok).toBe(false)
    expect(send.parse('x').ok).toBe(false)
  })

  it('names the field in the error, and never the value', () => {
    const result = send.parse({ ...good, to: ['secret-recipient'], draftId: 'secret-draft' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('to')
      expect(result.error).not.toContain('secret-recipient')
      expect(result.error).not.toContain('secret-draft')
    }
  })

  it('has a JSON schema that refuses unknown fields and no output schema', () => {
    expect(send.inputSchema.type).toBe('object')
    expect(send.inputSchema.additionalProperties).toBe(false)
    expect(Object.keys(send.inputSchema.properties as object).sort()).toEqual(['bcc', 'body', 'cc', 'subject', 'to'])
    expect(send.inputSchema.required).toEqual(['to', 'subject', 'body'])
  })
})

describe('tool names', () => {
  it('joins and splits', () => {
    expect(exposedToolName('gmail', 'send_message')).toBe('gmail__send_message')
    expect(splitToolName('gmail__send_message')).toEqual({ connectionName: 'gmail', toolName: 'send_message' })
    expect(splitToolName('work-mail__send_message')).toEqual({ connectionName: 'work-mail', toolName: 'send_message' })
  })

  it('splits at the first separator, so a tool name may hold one', () => {
    expect(splitToolName('gmail__a__b')).toEqual({ connectionName: 'gmail', toolName: 'a__b' })
  })

  it('refuses a name that is not of the form', () => {
    for (const name of ['check_call', 'gmail_send', '__send', 'gmail__', 'Gmail__send', 'a b__send']) {
      expect(splitToolName(name)).toBeNull()
    }
  })
})
