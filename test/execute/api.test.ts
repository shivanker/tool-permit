// A call of an API connection against the fake API and Postgres: the call
// store's claim and finish joined with the one request to the service.
// Guarantees 31 (where a stored key goes, and where it does not), 32 (one
// approval sends one request), 33 (what is sent is the normalised request and
// nothing besides), 37 (what counts as succeeded, unknown and failed), 38 (a
// call made under one key does not run under another) and 40 (AWS).

import { createServer } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { approveCall, createCall, getCall, openCallResult } from '../../src/core/calls.ts'
import type { KeyConnectionKind } from '../../src/core/catalogue.ts'
import { createLogger } from '../../src/core/log.ts'
import type { NormalisedRequest } from '../../src/core/request.ts'
import type { ApiKeyInput, Deps, Outcome } from '../../src/core/types.ts'
import type { SharedConfig } from '../../src/config.ts'
import { callApi } from '../../src/execute/api.ts'
import { createExecuteContext, createExecutor } from '../../src/execute/index.ts'
import { runCall } from '../../src/execute/run.ts'
import { grant, makeAgent } from '../core/fixtures.ts'
import { checkAwsSignature } from '../fake-api/aws.ts'
import { type FakeApi, startFakeApi } from '../fake-api/server.ts'
import { type Recorder, startRecorder } from '../fake-google/recorder.ts'
import { keyKindOf, makeApiConnection } from '../helpers/api-connection.ts'
import { expectCleanLog, type Harness, startHarness } from './harness.ts'
import { startSelfSignedTlsServer } from './tls-server.ts'

const TOKEN = 'github_pat_11TESTTOKEN_abcdefghij'
const AWS = { accessKeyId: 'AKIDEXAMPLE00000', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }
const MIB = 1024 * 1024

let h: Harness
let fake: FakeApi
let other: Recorder
let deps: Deps
let agentId: string
const connections = {} as Record<KeyConnectionKind, string>

beforeAll(async () => {
  fake = await startFakeApi()
  other = await startRecorder()
  h = await startHarness({ TEST_API_BASE_URL: fake.baseUrl })
  deps = { config: h.config.shared, pool: h.db.pool, log: createLogger((line) => h.log.push(line)) }
  agentId = await makeAgent(h.db.pool, 'alice', 'group-agent')
  h.sensitive.push(TOKEN, AWS.secretAccessKey, 'argument-text', 'answer-text')
  for (const kind of ['github', 'vercel', 'cloudflare', 'aws'] as const) connections[kind] = await connect(kind, kind)
})
afterAll(async () => {
  // Guarantee 21 and 31: no key, argument or answer in the log or on the console.
  expectCleanLog(h)
  await fake.stop()
  await other.stop()
  await h.stop()
})
beforeEach(() => {
  fake.reset()
  other.requests.length = 0
})

/** A connection with a stored key, granted to the agent. */
async function connect(name: string, kind: KeyConnectionKind, key: ApiKeyInput = kind === 'aws' ? AWS : { token: TOKEN }): Promise<string> {
  const { id } = await makeApiConnection(h.db.pool, 'alice', name, kind)
  await h.executor.setKey('alice', id, key, 'test key')
  await grant(h.db.pool, 'alice', agentId, id)
  return id
}

/** A call that the owner approved, not run yet. */
async function approved(connectionId: string, args: Record<string, unknown>): Promise<string> {
  const made = await createCall(deps, { profile: 'alice', agentId, connectionId, tool: 'request', arguments: args })
  if (!made.ok) throw new Error(`not created: ${made.reason}`)
  const result = await approveCall(deps, 'alice', made.call.id, made.call.bindingHash.toString('hex'))
  if (!result.ok) throw new Error(`not approved: ${result.reason}`)
  return made.call.id
}

async function outcomeOf(id: string) {
  const call = (await getCall(deps, 'alice', id))!
  const result = openCallResult(h.config.shared.historyKey, call)
  return { status: call.status, error: call.error, text: (result?.content[0] as { text: string } | undefined)?.text ?? null, isError: result?.isError }
}

/** Approves a call, runs it, and gives its outcome. */
async function run(kind: KeyConnectionKind, args: Record<string, unknown>) {
  const id = await approved(connections[kind], args)
  await h.executor.run('alice', id)
  return outcomeOf(id)
}

const GET = { method: 'GET', path: '/user' }

/** callApi alone, for what needs a short deadline or another configuration. The connection's generation is 2: made with 1, then a key stored. */
function call(options: { deadlineMs?: number; shared?: Partial<SharedConfig>; request?: Partial<NormalisedRequest>; generation?: number; kind?: KeyConnectionKind } = {}): Promise<Outcome> {
  const kind = options.kind ?? 'github'
  const ctx = createExecuteContext({ ...deps, config: { ...deps.config, ...options.shared } }, h.config.execute)
  const request: NormalisedRequest = { method: 'GET', host: 'api.github.com', path: '/user', query: '', headers: {}, body: null, ...options.request }
  const generation = options.generation ?? 2
  return callApi(ctx, { profile: 'alice', connectionId: connections[kind], kind: keyKindOf(kind), generation, request, beforeSend: async () => true, endsAt: Date.now() + 110_000 }, options.deadlineMs)
}
const textOf = (outcome: Outcome): string => {
  if (outcome.kind !== 'succeeded') throw new Error(`not succeeded: ${JSON.stringify(outcome)}`)
  return (outcome.result.content[0] as { text: string }).text
}

describe('33: what is sent is the normalised request, the credential and tool-permit\'s own headers, and nothing besides', () => {
  test('a request with a query, headers and a JSON body', async () => {
    const outcome = await run('github', {
      method: 'POST',
      path: '/repos/o/r/issues/%7e?q=b%2fc&a=%41',
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      json: { title: 'argument-text ü', a: 1 },
    })
    expect(outcome).toMatchObject({ status: 'succeeded', error: null })
    const body = '{"a":1,"title":"argument-text ü"}'
    expect(fake.requests).toEqual([
      {
        method: 'POST',
        host: 'api.github.com',
        target: '/repos/o/r/issues/~?q=b%2Fc&a=A',
        headers: {
          host: 'api.github.com',
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'content-type': 'application/json',
          authorization: `Bearer ${TOKEN}`,
          'user-agent': 'tool-permit',
          'accept-encoding': 'identity',
          'content-length': String(Buffer.byteLength(body)),
          connection: 'close',
        },
        body,
      },
    ])
  })

  test.each([
    ['vercel', 'api.vercel.com'],
    ['cloudflare', 'api.cloudflare.com'],
  ] as const)('%s, a request with nothing but a method and a path', async (kind, host) => {
    expect((await run(kind, { method: 'DELETE', path: '/v9/x!$&\'()*+,;=:@' })).status).toBe('succeeded')
    expect(fake.requests).toHaveLength(1)
    expect(fake.requests[0]).toMatchObject({ method: 'DELETE', host, target: '/v9/x!$&\'()*+,;=:@', body: '' })
    expect(Object.keys(fake.requests[0]!.headers).sort()).toEqual(['accept-encoding', 'authorization', 'connection', 'host', 'user-agent'])
  })
})

describe('40: a request for AWS is signed for the service and the region of its host, over the bytes on the wire', () => {
  test.each<[string, Record<string, unknown>, { service: string; region: string }]>([
    [
      'a query with pairs out of order, a repeated name, an empty value, no value, escapes and names of object properties',
      { method: 'GET', host: 'ec2.eu-west-1.amazonaws.com', path: '/', query: 'b=2&a=z&a=%3D%26+&c=&d&constructor=1&%C3%A9=%21%27%28%29%2A%2F'.replace('+', '%20') },
      { service: 'ec2', region: 'eu-west-1' },
    ],
    [
      'a form to a global service, which signs for us-east-1',
      {
        method: 'POST',
        host: 'iam.amazonaws.com',
        path: '/',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/xml,  application/json' },
        body: 'Action=ListUsers&Version=2010-05-08&PathPrefix=%2fteam',
      },
      { service: 'iam', region: 'us-east-1' },
    ],
    [
      'a JSON body with a target, to a service with another signing name',
      { method: 'POST', host: 'email.us-east-2.amazonaws.com', path: '/v2/x', headers: { 'X-Amz-Target': 'A.B', 'content-type': 'application/x-amz-json-1.1' }, json: { z: 'ü', a: [] } },
      { service: 'ses', region: 'us-east-2' },
    ],
    [
      'a path with escapes and an ARN, signed with the second escaping',
      { method: 'GET', host: 'lambda.eu-west-1.amazonaws.com', path: '/2015-03-31/functions/arn:aws:lambda:x%3ay%20z/' },
      { service: 'lambda', region: 'eu-west-1' },
    ],
    [
      'an S3 path, signed without it',
      { method: 'GET', host: 's3.us-west-2.amazonaws.com', path: '/bucket/a%20b:c$(1)+%C3%A9', query: 'acl' },
      { service: 's3', region: 'us-west-2' },
    ],
  ])('%s', async (_name, args, expected) => {
    expect((await run('aws', args)).status).toBe('succeeded')
    expect(fake.requests).toHaveLength(1)
    const request = fake.requests[0]!
    expect(request.host).toBe(args.host)
    const check = checkAwsSignature(request, AWS.secretAccessKey)
    expect(check).toMatchObject({ ...expected, accessKeyId: AWS.accessKeyId, valid: true })
    // Every header that the agent set is signed, and the secret is in none.
    const set = Object.keys((args.headers as Record<string, string> | undefined) ?? {}).map((name) => name.toLowerCase())
    expect(check.signedHeaders).toEqual(expect.arrayContaining(['host', 'x-amz-date', 'x-amz-content-sha256', ...set]))
    expect(JSON.stringify(request)).not.toContain(AWS.secretAccessKey)
    expect(checkAwsSignature({ ...request, target: `${request.target}x` }, AWS.secretAccessKey).valid).toBe(false)
  })

  test('a query that cannot be signed, or a host of another shape, sends nothing', async () => {
    expect(await run('aws', { method: 'GET', host: 'ec2.eu-west-1.amazonaws.com', path: '/', query: 'a=%FF' })).toMatchObject({ status: 'failed', error: 'not_signed' })
    for (const host of ['bucket.s3.eu-west-1.amazonaws.com', 'example.com', '127.0.0.1']) {
      expect(await call({ kind: 'aws', request: { host } }), host).toEqual({ kind: 'failed', error: 'host_not_allowed' })
    }
    expect(fake.requests).toHaveLength(0)
  })
})

describe('31: a stored key goes only to its kind\'s hosts, over https, and an answer that holds it is passed on without it', () => {
  test('a host that is not the kind\'s gets nothing', async () => {
    expect(await call({ request: { host: 'api.vercel.com' } })).toEqual({ kind: 'failed', error: 'host_not_allowed' })
    expect(fake.requests).toHaveLength(0)
  })

  test('over https, a server whose certificate does not check out gets nothing', async () => {
    const tls = await startSelfSignedTlsServer()
    try {
      expect(await call({ shared: { testApiBaseUrl: tls.baseUrl } })).toEqual({ kind: 'failed', error: 'connect_failed' })
      expect(tls.connections).toBe(1)
      expect(tls.bytes).toBe(0)
    } finally {
      await tls.stop()
    }
  })

  test('an answer that echoes the token holds it nowhere, neither in a header nor in the body', async () => {
    fake.switches.answer = 'echo_authorization'
    fake.switches.body = `${TOKEN}${TOKEN} `
    const { text } = await run('github', GET)
    const removed = '[removed by tool-permit]'
    expect(text).toBe(`HTTP 200\ncontent-type: application/json\netag: Bearer ${removed}\n\n${removed}${removed} Bearer ${removed}`)
  })

  test('an AWS secret in an answer is removed too', async () => {
    fake.switches.body = `<Secret>${AWS.secretAccessKey}</Secret>`
    const { text } = await run('aws', { method: 'GET', host: 'sts.amazonaws.com', path: '/' })
    expect(text).toContain('<Secret>[removed by tool-permit]</Secret>')
    expect(text).not.toContain(AWS.secretAccessKey)
  })

  test('a cut that goes through the token leaves no part of it', async () => {
    fake.switches.headers = {}
    fake.switches.body = 'x'.repeat(MIB - TOKEN.length + 1) + TOKEN
    const { text } = await run('github', GET)
    expect(text).not.toContain(TOKEN.slice(0, 6))
    expect(text!.endsWith(`x[removed by tool-permit]\n[tool-permit: the answer was cut after ${MIB} bytes: size]`)).toBe(true)
  })
})

describe('32: one approval sends one request', () => {
  test('a redirect is answered as a 302 without its address, and nothing follows it', async () => {
    fake.switches.answer = 'redirect'
    fake.switches.redirectTo = `${other.baseUrl}/signed?token=answer-text`
    expect(await run('github', GET)).toEqual({ status: 'succeeded', error: null, text: 'HTTP 302\n\n', isError: undefined })
    expect(fake.requests).toHaveLength(1)
    expect(other.requests).toHaveLength(0)
  })

  test.each([401, 421, 429, 500, 503])('a %i is the answer, and is not tried again', async (status) => {
    fake.switches.status = status
    fake.switches.headers = { 'www-authenticate': 'Bearer', 'set-cookie': 'a=b', 'retry-after': '0', connection: 'keep-alive' }
    fake.switches.body = 'answer-text'
    expect(await run('github', GET)).toEqual({ status: 'succeeded', error: null, text: `HTTP ${status}\nretry-after: 0\n\nanswer-text`, isError: true })
    expect(fake.requests).toHaveLength(1)
  })

  test('a broken answer is not asked for again, and three runs at once send one request', async () => {
    fake.switches.answer = 'drop_before_status'
    const id = await approved(connections.github, GET)
    await Promise.all([1, 2, 3].map(() => h.executor.run('alice', id)))
    await h.executor.run('alice', id)
    expect(fake.requests).toHaveLength(1)
    expect((await outcomeOf(id)).status).toBe('unknown')
  })

  test('a run that wakes after its deadline sends nothing, though its dispatch mark is set', async () => {
    const id = await approved(connections.github, GET)
    await runCall(createExecuteContext(deps, h.config.execute), deps, 'alice', id, 0)
    expect(await outcomeOf(id)).toMatchObject({ status: 'failed', error: 'not_dispatched' })
    expect(fake.requests).toHaveLength(0)
  })
})

describe('37: any HTTP answer is succeeded with its status; the body is given as far as it came', () => {
  test('the status, the listed headers in their order, and the body', async () => {
    fake.switches.headers = {
      'x-github-request-id': 'ID:1',
      'x-ratelimit-remaining': '59',
      link: '<https://api.github.com/user?page=2>; rel="next"',
      'content-type': 'text/plain',
      'x-something-else': 'no',
      location: 'https://elsewhere.example',
    }
    fake.switches.body = 'answer-text\nsecond line ü'
    expect((await run('github', GET)).text).toBe(
      'HTTP 200\ncontent-type: text/plain\nlink: <https://api.github.com/user?page=2>; rel="next"\nx-ratelimit-remaining: 59\nx-github-request-id: ID:1\n\nanswer-text\nsecond line ü',
    )
  })

  test.each([
    [204, 'GET'],
    [304, 'GET'],
    [200, 'HEAD'],
    [404, 'HEAD'],
    [599, 'HEAD'],
  ])('a %i to a %s has no body', async (status, method) => {
    fake.switches.status = status
    fake.switches.headers = {}
    fake.switches.body = ''
    expect(await run('github', { method, path: '/user' })).toEqual({ status: 'succeeded', error: null, text: `HTTP ${status}\n\n`, isError: status >= 400 ? true : undefined })
  })

  test('a body of exactly 1 MiB is whole; one byte more is cut and says so', async () => {
    fake.switches.headers = {}
    fake.switches.body = 'x'.repeat(MIB)
    expect((await run('github', GET)).text).toBe(`HTTP 200\n\n${'x'.repeat(MIB)}`)
    fake.switches.body = 'x'.repeat(MIB + 1)
    expect((await run('github', GET)).text).toBe(`HTTP 200\n\n${'x'.repeat(MIB)}\n[tool-permit: the answer was cut after ${MIB} bytes: size]`)
  })

  test('a body without an end is cut at 1 MiB', async () => {
    fake.switches.answer = 'endless_body'
    const { status, text } = await run('github', GET)
    expect(status).toBe('succeeded')
    expect(text!.endsWith(`x\n[tool-permit: the answer was cut after ${MIB} bytes: size]`)).toBe(true)
  })

  test('a body that takes too long is cut at the deadline', async () => {
    fake.switches.answer = 'slow_body'
    fake.switches.body = 'answer-text'
    expect(textOf(await call({ deadlineMs: 300 }))).toMatch(/\n\nanswer-text\.+\n\[tool-permit: the answer was cut after \d+ bytes: time\]$/)
  })

  test('a connection that breaks in the body: what came is given', async () => {
    fake.switches.answer = 'drop_after_status'
    fake.switches.headers = {}
    fake.switches.body = 'answer-text'
    expect(await run('github', GET)).toMatchObject({ status: 'succeeded', text: 'HTTP 200\n\nanswer-text\n[tool-permit: the answer was cut after 11 bytes: broken]' })
  })

  test('a body that is not UTF-8 is not shown; one cut in the middle of a character is text', async () => {
    fake.switches.headers = {}
    fake.switches.body = Buffer.from([0x50, 0x4b, 0xff, 0x00])
    expect((await run('github', GET)).text).toBe('HTTP 200\n\n[tool-permit: the body is not UTF-8 text and is not shown; it has 4 bytes]')
    // A whole body that ends in the middle of a character is not UTF-8 either.
    fake.switches.body = Buffer.from('ü').subarray(0, 1)
    expect((await run('github', GET)).text).toContain('not UTF-8')
    fake.switches.body = `x${'ü'.repeat(MIB / 2)}`
    const { text } = await run('github', GET)
    expect(text).toBe(`HTTP 200\n\nx${'ü'.repeat(MIB / 2 - 1)}\n[tool-permit: the answer was cut after ${MIB} bytes: size]`)
  })
})

describe('37: no status line after the request was written is unknown; a connection never made is failed', () => {
  test.each([
    ['drop_before_status', 'connection_lost'],
    ['not_http', 'bad_response'],
  ] as const)('%s', async (answer, error) => {
    fake.switches.answer = answer
    expect(await run('github', { method: 'POST', path: '/x', json: {} })).toEqual({ status: 'unknown', error, text: null, isError: undefined })
    expect(fake.requests).toHaveLength(1)
  })

  test.each([600, 999])('a status of %i', async (status) => {
    fake.switches.status = status
    expect(await run('github', GET)).toMatchObject({ status: 'unknown', error: 'bad_response' })
  })

  test('a 101 that nobody asked for', async () => {
    fake.switches.status = 101
    fake.switches.headers = { connection: 'upgrade', upgrade: 'x' }
    expect(await run('github', GET)).toMatchObject({ status: 'unknown', error: 'connection_lost' })
  })

  test('no answer before the deadline', async () => {
    fake.switches.answer = 'hang'
    expect(await call({ deadlineMs: 200 })).toEqual({ kind: 'unknown', error: 'timeout' })
    expect(fake.requests).toHaveLength(1)
  })

  test('a port that nothing listens on', async () => {
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    await new Promise((resolve) => server.close(resolve))
    expect(await call({ shared: { testApiBaseUrl: `http://127.0.0.1:${port}` } })).toEqual({ kind: 'failed', error: 'connect_failed' })
  })
})

describe('38: a call made under one key does not run under another, and a forgotten key sends nothing', () => {
  let own: string
  let names = 0
  beforeEach(async () => {
    own = await connect(`own-${++names}`, 'github')
  })
  afterEach(() => {
    expect(fake.requests).toHaveLength(0)
  })

  test('a key replaced between the approval and the run fails the call', async () => {
    const id = await approved(own, GET)
    await h.executor.setKey('alice', own, { token: TOKEN }, 'test key')
    await h.executor.run('alice', id)
    expect(await outcomeOf(id)).toMatchObject({ status: 'failed', error: 'recheck:account' })
  })

  test('a forgotten key sends nothing', async () => {
    const id = await approved(own, GET)
    await h.executor.forget('alice', own)
    await h.executor.run('alice', id)
    expect(await outcomeOf(id)).toMatchObject({ status: 'failed', error: 'no_key' })
  })

  test('a key of another generation than the claim read is not used', async () => {
    expect(await call({ generation: 1 })).toEqual({ kind: 'failed', error: 'generation_changed' })
  })

  test.each([
    ['replaced', (id: string) => h.executor.setKey('alice', id, { token: TOKEN }, null)],
    ['forgotten', (id: string) => h.executor.forget('alice', id)],
  ] as const)('a key %s just before the dispatch mark sends nothing', async (_name, change) => {
    const id = await approved(own, GET)
    // The call store's second transaction is the mark (the claim is the first).
    let transactions = 0
    const pool = new Proxy(h.db.pool, {
      get(target, name) {
        if (name !== 'connect') return Reflect.get(target, name, target)
        return async (...callback: unknown[]) => {
          if (callback.length > 0) return (target.connect as (...a: unknown[]) => unknown)(...callback)
          transactions += 1
          if (transactions === 2) await change(own)
          return target.connect()
        }
      },
    })
    await runCall(createExecuteContext(deps, h.config.execute), { ...deps, pool }, 'alice', id)
    expect(await outcomeOf(id)).toMatchObject({ status: 'failed', error: 'not_dispatched' })
  })

  test('a vault key that does not open the stored key sends nothing', async () => {
    const id = await approved(own, GET)
    await createExecutor(deps, { ...h.config.execute, vaultKey: Buffer.alloc(32) }).run('alice', id)
    expect(await outcomeOf(id)).toMatchObject({ status: 'failed', error: 'no_key' })
  })
})
