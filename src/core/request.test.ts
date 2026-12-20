import { describe, expect, it } from 'vitest'
import { type KeyKind, catalogueKind } from './catalogue.ts'
import { canonicalJson } from './hash.ts'
import type { NormalisedRequest } from './request.ts'

const parse = (kind: string, args: unknown) => (catalogueKind(kind, { testGoogleBaseUrl: null }) as KeyKind).tools[0]!.parse(args)

const base: NormalisedRequest = { method: 'GET', host: 'api.github.com', path: '/x', query: '', headers: {}, body: null }
const aws = { method: 'POST', host: 'iam.amazonaws.com', path: '/' }
const json = { 'content-type': 'application/json' }
const form = { 'content-type': 'application/x-www-form-urlencoded' }
const SECRET = 'a-secret-value'

/** What an agent gives, and the parts of the normalised request that follow from it. */
const accepted: [string, string, Record<string, unknown>, Partial<NormalisedRequest>][] = [
  ['the least', 'github', { method: 'GET', path: '/x' }, {}],
  ['the root path', 'github', { method: 'GET', path: '/' }, { path: '/' }],
  ['the kind\'s own host', 'github', { method: 'GET', host: 'api.github.com', path: '/x' }, {}],
  ['a path that ends with a slash', 'github', { method: 'GET', path: '/x/' }, { path: '/x/' }],
  ['every character that a path may hold', 'github', { method: 'GET', path: "/aZ09-._~!$&'()*+,;=:@" }, { path: "/aZ09-._~!$&'()*+,;=:@" }],
  ['escapes that need not be there', 'github', { method: 'GET', path: '/%61%5F%2d%7e' }, { path: '/a_-~' }],
  ['escapes in lower case', 'github', { method: 'GET', path: '/a%c3%a9%20b' }, { path: '/a%C3%A9%20b' }],
  ['an escaped percent sign', 'github', { method: 'GET', path: '/%2561' }, { path: '/%2561' }],
  ['dots that are not a segment', 'github', { method: 'GET', path: '/.github/a..b/...' }, { path: '/.github/a..b/...' }],
  ['a query in the path', 'github', { method: 'GET', path: '/x?b=%31&a=%2f' }, { query: 'b=1&a=%2F' }],
  ['a query of its own', 'github', { method: 'GET', path: '/x', query: 'b=2&a=1&a=/?' }, { query: 'b=2&a=1&a=/?' }],
  ['an empty query', 'github', { method: 'GET', path: '/x?' }, { query: '' }],
  [
    'header names in any case, and spaces around a value',
    'github',
    { method: 'GET', path: '/x', headers: { Accept: ' application/json ', 'X-GitHub-Api-Version': '2022-11-28' } },
    { headers: { accept: 'application/json', 'x-github-api-version': '2022-11-28' } },
  ],
  ['a JSON value', 'github', { method: 'POST', path: '/x', json: { b: [1, null], a: 'é' } }, { method: 'POST', headers: json, body: '{"a":"é","b":[1,null]}' }],
  ['the JSON value null', 'github', { method: 'PUT', path: '/x', json: null }, { method: 'PUT', headers: json, body: 'null' }],
  [
    'a JSON value with another JSON type',
    'github',
    { method: 'PATCH', path: '/x', json: {}, headers: { 'content-type': 'application/vnd.github+json; charset=utf-8' } },
    { method: 'PATCH', headers: { 'content-type': 'application/vnd.github+json; charset=utf-8' }, body: '{}' },
  ],
  [
    'a JSON body, in its canonical form',
    'github',
    { method: 'POST', path: '/x', headers: { 'content-type': 'Application/JSON' }, body: '{ "b" : 1.0, "\\u0061":"\\u0062", "n": 1e3 }' },
    { method: 'POST', headers: { 'content-type': 'Application/JSON' }, body: '{"a":"b","b":1,"n":1000}' },
  ],
  ['a form body', 'github', { method: 'POST', path: '/x', headers: form, body: 'q=%61+b%2f' }, { method: 'POST', headers: form, body: 'q=a+b%2F' }],
  [
    'a body of another type, as given',
    'github',
    { method: 'POST', path: '/x', headers: { 'content-type': 'text/plain' }, body: '{"a": 1, "a": 2}\n%61' },
    { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"a": 1, "a": 2}\n%61' },
  ],
  ['an empty body', 'github', { method: 'DELETE', path: '/x', headers: { 'content-type': 'text/plain' }, body: '' }, { method: 'DELETE', headers: { 'content-type': 'text/plain' }, body: '' }],
  ['a content type without a body', 'github', { method: 'GET', path: '/x', headers: json }, { headers: json }],
  [
    'an AWS form body',
    'aws',
    { ...aws, headers: form, body: 'Action=AttachRolePolicy&PolicyArn=arn%3aaws%3aiam%3A%3Aaws%3Apolicy%2FReadOnlyAccess&Empty=&Flag' },
    { ...aws, method: 'POST', headers: form, body: 'Action=AttachRolePolicy&PolicyArn=arn%3Aaws%3Aiam%3A%3Aaws%3Apolicy%2FReadOnlyAccess&Empty=&Flag' },
  ],
  [
    'an AWS JSON body with its target',
    'aws',
    {
      method: 'POST',
      host: 'dynamodb.eu-west-1.amazonaws.com',
      path: '/',
      headers: { 'Content-Type': 'application/x-amz-json-1.0', 'X-Amz-Target': 'DynamoDB_20120810.ListTables' },
      body: '{ }',
    },
    {
      method: 'POST',
      host: 'dynamodb.eu-west-1.amazonaws.com',
      path: '/',
      headers: { 'content-type': 'application/x-amz-json-1.0', 'x-amz-target': 'DynamoDB_20120810.ListTables' },
      body: '{}',
    },
  ],
  ['an AWS query', 'aws', { method: 'GET', host: 's3.eu-west-1.amazonaws.com', path: '/bucket?list-type=2&prefix=a%2fb&acl' }, { host: 's3.eu-west-1.amazonaws.com', path: '/bucket', query: 'list-type=2&prefix=a%2Fb&acl' }],
]

describe('a request that is accepted', () => {
  it.each(accepted)('%s', (_name, kind, args, expected) => {
    expect(parse(kind, args)).toEqual({ ok: true, value: { ...base, ...expected } })
  })

  it.each(accepted)('parse() returns its own output unchanged: %s', (_name, kind, args) => {
    const first = parse(kind, args)
    if (!first.ok) throw new Error(first.error)
    // As the claim does it: stored as canonical JSON, and read again.
    const again = parse(kind, JSON.parse(canonicalJson(first.value)))
    expect(again.ok && canonicalJson(again.value)).toBe(canonicalJson(first.value))
  })

  it('takes every part up to its limit', () => {
    expect(parse('github', { method: 'GET', path: `/${'a'.repeat(2047)}`, query: 'q'.repeat(4096), headers: { accept: 'x'.repeat(256) } }).ok).toBe(true)
    expect(parse('github', { method: 'POST', path: '/', headers: { 'content-type': 'text/plain' }, body: 'é'.repeat(32 * 1024) }).ok).toBe(true)
  })
})

const post = { method: 'POST', path: '/x' }

/** The name of the case, the kind, the arguments, and the field that the error must name. */
const refused: [string, string, Record<string, unknown>, string][] = [
  ['another host', 'github', { method: 'GET', path: '/x', host: 'evil.test' }, 'host'],
  ['another kind\'s host', 'github', { method: 'GET', path: '/x', host: 'api.vercel.com' }, 'host'],
  ['the host in capitals', 'github', { method: 'GET', path: '/x', host: 'API.github.com' }, 'host'],
  ['AWS without a host', 'aws', { method: 'GET', path: '/' }, 'host'],
  ['an AWS host with more labels', 'aws', { method: 'GET', path: '/', host: 'bucket.s3.eu-west-1.amazonaws.com' }, 'host'],
  ['a method off the list', 'github', { method: 'TRACE', path: '/x' }, 'method'],
  ['a method in lower case', 'github', { method: 'get', path: '/x' }, 'method'],
  ['an unknown field', 'github', { method: 'GET', path: '/x', url: 'https://evil.test' }, 'url'],

  ['a path without its slash', 'github', { method: 'GET', path: 'x' }, 'path'],
  ['an empty path', 'github', { method: 'GET', path: '' }, 'path'],
  ['a whole URL as the path', 'github', { method: 'GET', path: 'https://evil.test/' }, 'path'],
  ['a path that names a host', 'github', { method: 'GET', path: '//evil.test/x' }, 'path'],
  ['an empty segment', 'github', { method: 'GET', path: '/a//b' }, 'path'],
  ['a dot segment', 'github', { method: 'GET', path: '/a/./b' }, 'path'],
  ['a dot-dot segment', 'github', { method: 'GET', path: '/a/../b' }, 'path'],
  ['a dot-dot segment at the end', 'github', { method: 'GET', path: '/a/..' }, 'path'],
  ['an escaped dot segment', 'github', { method: 'GET', path: '/a/%2e/b' }, 'path'],
  ['an escaped dot-dot segment', 'github', { method: 'GET', path: '/a/.%2E/b' }, 'path'],
  ['an escaped slash', 'github', { method: 'GET', path: '/a%2Fb' }, 'path'],
  ['an escaped slash in lower case', 'github', { method: 'GET', path: '/a%2fb' }, 'path'],
  ['an escaped backslash', 'github', { method: 'GET', path: '/a%5cb' }, 'path'],
  ['a backslash', 'github', { method: 'GET', path: '/a\\b' }, 'path'],
  ['an escaped line feed', 'github', { method: 'GET', path: '/a%0Ab' }, 'path'],
  ['an escaped NUL', 'github', { method: 'GET', path: '/a%00' }, 'path'],
  ['an escaped DEL', 'github', { method: 'GET', path: '/a%7f' }, 'path'],
  ['a fragment', 'github', { method: 'GET', path: '/a#b' }, 'path'],
  ['a space', 'github', { method: 'GET', path: '/a b' }, 'path'],
  ['a tab', 'github', { method: 'GET', path: '/a\tb' }, 'path'],
  ['a letter that is not ASCII', 'github', { method: 'GET', path: '/é' }, 'path'],
  ['half an escape', 'github', { method: 'GET', path: '/a%2' }, 'path'],
  ['an escape that is not hex', 'github', { method: 'GET', path: '/a%zz' }, 'path'],
  ['a path over 2048 characters', 'github', { method: 'GET', path: `/${'a'.repeat(2048)}` }, 'path'],

  ['two queries', 'github', { method: 'GET', path: '/x?a=1', query: 'a=2' }, 'query'],
  ['two queries, one empty', 'github', { method: 'GET', path: '/x?a=1', query: '' }, 'query'],
  ['a fragment in the query', 'github', { method: 'GET', path: '/x', query: 'a#b' }, 'query'],
  ['a space in the query', 'github', { method: 'GET', path: '/x?a=b c' }, 'query'],
  ['an apostrophe in the query, which a URL parser rewrites', 'github', { method: 'GET', path: "/x?a='b'" }, 'query'],
  ['a query over 4096 characters', 'github', { method: 'GET', path: '/x', query: 'q'.repeat(4097) }, 'query'],
  ['a plus sign in an AWS query', 'aws', { method: 'GET', host: 'iam.amazonaws.com', path: '/?a=b+c' }, 'query'],
  ['a second equals sign in an AWS pair', 'aws', { method: 'GET', host: 'iam.amazonaws.com', path: '/?a=b=c' }, 'query'],
  ['an empty AWS pair', 'aws', { method: 'GET', host: 'iam.amazonaws.com', path: '/?a=b&&c=d' }, 'query'],

  ['an Authorization header', 'github', { method: 'GET', path: '/x', headers: { Authorization: `Bearer ${SECRET}` } }, 'headers'],
  ['a Cookie header', 'github', { method: 'GET', path: '/x', headers: { cookie: SECRET } }, 'headers'],
  ['a Host header', 'github', { method: 'GET', path: '/x', headers: { host: 'evil.test' } }, 'headers'],
  ['a header of another kind', 'vercel', { method: 'GET', path: '/x', headers: { 'x-github-api-version': '1' } }, 'headers'],
  ['an AWS header off the list', 'aws', { ...aws, headers: { 'x-amz-security-token': SECRET } }, 'headers'],
  ['a header twice, in two spellings', 'github', { method: 'GET', path: '/x', headers: { accept: 'a', Accept: 'b' } }, 'headers'],
  ['a line feed in a header', 'github', { method: 'GET', path: '/x', headers: { accept: `a\r\nAuthorization: ${SECRET}` } }, 'headers'],
  ['a header that is not ASCII', 'github', { method: 'GET', path: '/x', headers: { accept: 'é' } }, 'headers'],
  ['a header over 256 characters', 'github', { method: 'GET', path: '/x', headers: { accept: 'a'.repeat(257) } }, 'headers'],
  ['a header that is not text', 'github', { method: 'GET', path: '/x', headers: { accept: 1 } }, 'headers'],

  ['a body with GET', 'github', { method: 'GET', path: '/x', headers: json, body: '{}' }, 'body'],
  ['a JSON value with HEAD', 'github', { method: 'HEAD', path: '/x', json: {} }, 'body'],
  ['a body without a content type', 'github', { ...post, body: 'x' }, 'body'],
  ['a body and a JSON value', 'github', { ...post, headers: json, body: '{}', json: {} }, 'json'],
  ['a JSON value with a type that is not JSON', 'github', { ...post, headers: form, json: {} }, 'json'],
  ['a repeated key in a JSON body', 'github', { ...post, headers: json, body: '{"query":"a","query":"b"}' }, 'body'],
  ['a repeated key under two spellings', 'github', { ...post, headers: json, body: '{"query":"a","\\u0071uery":"b"}' }, 'body'],
  ['a repeated key in a body of a +json type', 'github', { ...post, headers: { 'content-type': 'application/vnd.github+json' }, body: '{"a":1,"a":1}' }, 'body'],
  ['a JSON body that is not JSON', 'github', { ...post, headers: json, body: SECRET }, 'body'],
  ['an empty JSON body', 'github', { ...post, headers: json, body: '' }, 'body'],
  ['an integer beyond 2^53 - 1 in a JSON body', 'github', { ...post, headers: json, body: '{"id":9007199254740993}' }, 'body'],
  ['such an integer in a JSON value', 'github', { ...post, json: { id: 9007199254740992 } }, 'body'],
  ['a lone surrogate in a JSON body', 'github', { ...post, headers: json, body: '"\\ud800"' }, 'body'],
  ['a JSON value nested too deeply to write', 'github', { ...post, json: JSON.parse(`${'['.repeat(100_000)}${']'.repeat(100_000)}`) }, 'body'],
  ['JSON in a form body', 'github', { ...post, headers: form, body: '{"a":1}' }, 'body'],
  ['a plus sign in an AWS form body', 'aws', { ...aws, headers: form, body: 'a=b+c' }, 'body'],
  ['a body over 64 KiB', 'github', { ...post, headers: { 'content-type': 'text/plain' }, body: `${'é'.repeat(32 * 1024)}x` }, 'body'],
  ['a JSON body whose canonical form is over 64 KiB', 'github', { ...post, headers: json, body: `[${Array(9_000).fill('1e15').join(',')}]` }, 'body'],
]

describe('guarantee 34: a request that cannot be normalised is refused', () => {
  it.each(refused)('%s', (_name, kind, args, field) => {
    const result = parse(kind, args)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      // The error names the field and never holds a value.
      expect(result.error).toContain(field)
      expect(result.error).not.toContain(SECRET)
      expect(result.error).not.toContain('evil')
    }
  })

  it.each([null, undefined, 'x', [], 1])('arguments that are not an object: %s', (args) => {
    expect(parse('github', args).ok).toBe(false)
  })

  it('takes time in proportion to the length, also for text that fails at its end', () => {
    const started = performance.now()
    parse('aws', { ...aws, headers: form, body: `${'a=b&'.repeat(16_000)}!` })
    parse('aws', { ...aws, headers: form, body: `${'a'.repeat(64_000)}!` })
    parse('github', { ...post, headers: form, body: `${'%41'.repeat(21_000)}!` })
    expect(performance.now() - started).toBeLessThan(200)
  })
})
