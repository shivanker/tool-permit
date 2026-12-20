import { describe, expect, it } from 'vitest'
import { type KeyKind, type OAuthKind, apiOrigin, catalogueKind, catalogueTool, exposedToolName, keyKindTools, shippedRules, splitToolName } from './catalogue.ts'
import { cachedToolHash } from './hash.ts'
import { checkMatch, matchesRequest } from './patterns.ts'
import type { NormalisedRequest } from './request.ts'

const gmail = catalogueKind('gmail', { testGoogleBaseUrl: null }) as OAuthKind
const keyKind = (kind: string) => catalogueKind(kind, { testGoogleBaseUrl: null }) as KeyKind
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

describe('the kinds that use a stored key', () => {
  it.each([
    ['github', 'https://api.github.com', 'bearer'],
    ['vercel', 'https://api.vercel.com', 'bearer'],
    ['cloudflare', 'https://api.cloudflare.com', 'bearer'],
    ['aws', 'https://amazonaws.com', 'sigv4'],
  ])('%s has the url %s, the scheme %s and one tool, request', (name, url, scheme) => {
    const kind = keyKind(name)
    expect(kind).toMatchObject({ auth: 'key', kind: name, url, scheme })
    expect(kind.tools.map((item) => [item.name, item.card])).toEqual([['request', 'request']])
    expect(kind.tools[0]!.inputSchema).toMatchObject({ type: 'object', additionalProperties: false })
  })

  it('a test Google does not move them', () => {
    expect(catalogueKind('github', { testGoogleBaseUrl: 'http://127.0.0.1:9' })!.url).toBe('https://api.github.com')
  })

  it('the description names the host and the headers, and says that no credentials may be sent', () => {
    const text = keyKind('github').tools[0]!.description
    for (const part of ['api.github.com', 'accept, content-type, x-github-api-version', 'do not send an Authorization header', 'redirect is not followed', '1 MiB']) {
      expect(text).toContain(part)
    }
    expect(keyKind('aws').tools[0]!.description).toContain('<service>.<region>.amazonaws.com')
  })

  it('what is stored in connections.tools reads back with its hash, after a trip through JSON', () => {
    for (const name of ['github', 'vercel', 'cloudflare', 'aws']) {
      const stored = JSON.parse(JSON.stringify(keyKindTools(keyKind(name)))) as unknown
      expect(cachedToolHash(stored, 'request')?.length).toBe(32)
      expect(cachedToolHash(stored, 'send_message')).toBeNull()
    }
  })

  it('a request goes to the host it names, to the fake API in tests, and nowhere for a host of another kind', () => {
    const real = { testApiBaseUrl: null }
    const fake = { testApiBaseUrl: 'http://127.0.0.1:9' }
    expect(apiOrigin(keyKind('github'), 'api.github.com', real)).toBe('https://api.github.com')
    expect(apiOrigin(keyKind('aws'), 'sts.eu-west-1.amazonaws.com', real)).toBe('https://sts.eu-west-1.amazonaws.com')
    expect(apiOrigin(keyKind('github'), 'api.github.com', fake)).toBe('http://127.0.0.1:9')
    for (const config of [real, fake]) {
      expect(apiOrigin(keyKind('github'), 'api.vercel.com', config)).toBeNull()
      expect(apiOrigin(keyKind('aws'), 'amazonaws.com', config)).toBeNull()
    }
  })
})

describe('guarantee 39: the rules that ship with a kind deny what they name', () => {
  /** The numbers of the shipped rules that match a request, after it went through parse(). */
  function matching(kind: KeyKind['kind'], args: Record<string, unknown>): number[] {
    const parsed = keyKind(kind).tools[0]!.parse(args)
    if (!parsed.ok) throw new Error(parsed.error)
    return shippedRules(kind).flatMap((rule, index) => (matchesRequest(rule.match, parsed.value as NormalisedRequest) ? [index] : []))
  }
  const form = (host: string, body: string) => ({ method: 'POST', host, path: '/', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })
  const query = (host: string, text: string) => ({ method: 'GET', host, path: '/', query: text })
  const target = (name: string, headers = {}) => ({
    method: 'POST',
    host: 'secretsmanager.eu-west-1.amazonaws.com',
    path: '/',
    headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': name, ...headers },
    body: '{"SecretId":"x"}',
  })
  const send = (method: string) => (path: string) => ({ method, path })
  const post = send('POST')
  const get = send('GET')

  it('every rule is a deny with patterns that compile and a note that fits, and Gmail has none', () => {
    expect(shippedRules('gmail')).toEqual([])
    for (const kind of ['github', 'vercel', 'cloudflare', 'aws'] as const) {
      expect(shippedRules(kind).length).toBeGreaterThan(0)
      for (const rule of shippedRules(kind)) {
        expect(rule).toMatchObject({ tool: 'request', action: 'deny' })
        expect(checkMatch(rule.match)).toEqual({ ok: true, match: rule.match })
        expect(rule.note.length).toBeLessThanOrEqual(200)
      }
    }
  })

  // Each entry: the number of the rule, and requests that this rule and no other matches.
  it.each([
    ['github', 0, [post('/user/keys'), post('/user/gpg_keys'), post('/user/ssh_signing_keys'), post('/user/%6beys'), post('/USER/keys/'), post('/user/keys?x=1')]],
    ['github', 1, [post('/repos/o/r/keys'), post('/repositories/42/keys')]],
    [
      'github',
      2,
      [
        post('/repos/o/r/actions/runners/registration-token'),
        post('/orgs/o/actions/runners/remove-token'),
        post('/enterprises/e/actions/runners/registration-token'),
      ],
    ],
    ['github', 3, [post('/app/installations/1/access_tokens'), post('/applications/Iv1.x/token/scoped')]],
    ['vercel', 0, [post('/v3/user/tokens'), post('/v12/user/tokens?teamId=t'), post('/user/tokens')]],
    ['vercel', 1, [get('/v9/projects/p/env'), get('/v10/projects/p/env?decrypt=true'), get('/v1/projects/p/env/id'), get('/v1/env'), get('/v3/env/pull/p/production')]],
    ['cloudflare', 0, [post('/client/v4/user/tokens'), post('/client/v4/accounts/a/tokens')]],
    ['cloudflare', 1, [send('PUT')('/client/v4/user/tokens/t/value'), send('PUT')('/client/v4/accounts/a/tokens/t/value')]],
    ['cloudflare', 2, [post('/client/v4/accounts/a/access/service_tokens'), post('/client/v4/zones/z/access/service_tokens'), post('/client/v4/accounts/a/access/service_tokens/t/rotate')]],
    ['cloudflare', 3, [get('/client/v4/accounts/a/cfd_tunnel/t/token')]],
    [
      'aws',
      0,
      [
        query('iam.amazonaws.com', 'Action=CreateAccessKey&Version=2010-05-08'),
        query('iam.amazonaws.com', 'Version=2010-05-08&Action=CreateLoginProfile'),
        query('iam.us-east-1.amazonaws.com', 'Action=UpdateLoginProfile'),
        // The action in a query of a POST, and one hidden behind another.
        { ...query('iam.amazonaws.com', 'Action=ListUsers&Action=UploadSSHPublicKey'), method: 'POST' },
        query('iam.amazonaws.com', '%41ction=Create%41ccessKey'),
      ],
    ],
    [
      'aws',
      1,
      [
        form('iam.amazonaws.com', 'Action=CreateAccessKey&UserName=u&Version=2010-05-08'),
        form('iam.amazonaws.com', 'UserName=u&Action=CreateServiceSpecificCredential'),
        form('iam.amazonaws.com', '%41ction=Reset%53erviceSpecificCredential'),
      ],
    ],
    ['aws', 2, [query('sts.amazonaws.com', 'Action=AssumeRole&RoleArn=x'), query('sts.eu-west-1.amazonaws.com', 'Action=GetSessionToken')]],
    ['aws', 3, [form('sts.eu-west-1.amazonaws.com', 'Action=AssumeRoleWithWebIdentity&RoleArn=x'), form('sts.amazonaws.com', 'Action=GetFederationToken')]],
    ['aws', 4, [query('ec2.us-east-1.amazonaws.com', 'Action=CreateKeyPair&KeyName=k')]],
    ['aws', 5, [form('ec2.us-east-1.amazonaws.com', 'Action=GetPasswordData&InstanceId=i')]],
    ['aws', 6, [target('secretsmanager.GetSecretValue'), target('secretsmanager.BatchGetSecretValue', { accept: 'a' })]],
  ] as const)('%s, rule %i', (kind, index, requests) => {
    for (const args of requests) expect({ args, rules: matching(kind, args) }).toEqual({ args, rules: [index] })
  })

  it.each([
    ['github', [get('/repos/o/r/issues'), get('/user/keys'), get('/repos/o/r/keys'), post('/repos/o/r/issues'), post('/repos/o/keys/issues'), get('/repos/o/r/actions/runners')]],
    ['vercel', [get('/v9/projects'), get('/v9/projects/env'), get('/v6/deployments'), get('/v1/projects/p/environments'), post('/v10/projects/p/env'), get('/v5/user/tokens')]],
    ['cloudflare', [get('/client/v4/zones'), get('/client/v4/user/tokens'), get('/client/v4/user/tokens/verify'), post('/client/v4/zones/z/dns_records'), get('/client/v4/accounts/a/cfd_tunnel')]],
    [
      'aws',
      [
        query('iam.amazonaws.com', 'Action=ListAccessKeys&Version=2010-05-08'),
        form('iam.amazonaws.com', 'Action=ListUsers&UserName=CreateAccessKey'),
        query('sts.amazonaws.com', 'Action=GetCallerIdentity'),
        query('ec2.us-east-1.amazonaws.com', 'Action=DescribeInstances'),
        // Another service may have an action of the same name.
        query('rds.us-east-1.amazonaws.com', 'Action=CreateKeyPair'),
        target('secretsmanager.ListSecrets'),
        target('secretsmanager.DescribeSecret', { accept: 'secretsmanager.GetSecretValue' }),
      ],
    ],
  ] as const)('%s: ordinary requests match none', (kind, requests) => {
    for (const args of requests) expect({ args, rules: matching(kind, args) }).toEqual({ args, rules: [] })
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
