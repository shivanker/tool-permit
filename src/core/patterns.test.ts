import { describe, expect, it } from 'vitest'
import { MAX_PATTERN_CHARS, checkMatch, headersText, matchesRequest } from './patterns.ts'
import type { NormalisedRequest } from './request.ts'

const request: NormalisedRequest = {
  method: 'POST',
  host: 'api.github.com',
  path: '/repos/o/r/issues',
  query: 'a=1&b=2',
  headers: { 'content-type': 'application/json', accept: '*/*' },
  body: '{"title":"one\\ntwo"}',
}

describe('checkMatch', () => {
  it('accepts patterns for any of the six parts', () => {
    const match = { method: 'GET|HEAD', host: '.*', path: '/repos/[^/]+/.*', query: '', headers: '(?i).*accept.*', body: '\\{.*\\}' }
    expect(checkMatch(match)).toEqual({ ok: true, match })
    expect(checkMatch({ path: 'a'.repeat(MAX_PATTERN_CHARS) }).ok).toBe(true)
  })

  it.each([
    ['null', null],
    ['text', '/x'],
    ['a list', ['/x']],
    ['no pattern at all', {}],
    ['a part that does not exist', { url: '.*' }],
    ['a part that does not exist next to one that does', { path: '.*', Path: '.*' }],
    ['a pattern that is not text', { path: 1 }],
    ['a pattern that is null', { path: null }],
    ['a pattern over 512 characters', { path: 'a'.repeat(MAX_PATTERN_CHARS + 1) }],
  ])('refuses %s', (_name, match) => {
    expect(checkMatch(match).ok).toBe(false)
  })
})

describe('guarantee 36: a pattern that RE2 refuses is not accepted, and a hostile text does not make matching slow', () => {
  it.each([
    ['a look-ahead', '(?=secret)'],
    ['a negative look-ahead', '(?!secret).*'],
    ['a look-behind', '(?<=secret)b'],
    ['a back-reference', '(a)\\1'],
    ['an open group', '(secret'],
    ['an open class', '[secret'],
    ['a repetition that would grow huge', '((a{100}){100}){100}'],
  ])('refuses %s, and the error names the part and not the pattern', (_name, pattern) => {
    const checked = checkMatch({ method: 'GET', path: pattern })
    expect(checked.ok).toBe(false)
    if (!checked.ok) {
      expect(checked.error).toContain('match.path')
      expect(checked.error).not.toContain('secret')
      expect(checked.error).not.toContain(pattern)
    }
  })

  // Each of these makes a backtracking engine try every split of the text,
  // which for 64 KiB would not end. Here the time grows with the length.
  it.each(['(a+)+$', '(a|a)*', '(a*)*b', '(.*a){20}c'])('%s on 64 KiB finishes soon', (pattern) => {
    const text = `${'a'.repeat(64 * 1024 - 1)}!`
    const started = performance.now()
    expect(matchesRequest({ body: pattern }, { ...request, body: text })).toBe(false)
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})

describe('matchesRequest', () => {
  it('a pattern must match the whole of its part', () => {
    expect(matchesRequest({ path: '/repos/o/r/issues' }, request)).toBe(true)
    for (const path of ['/repos', 'issues', '/repos/o/r', '/repos/o/r/issues/1', '/repos/o|/repos/o/r']) {
      expect(matchesRequest({ path }, request)).toBe(false)
    }
  })

  it('every pattern must match', () => {
    expect(matchesRequest({ method: 'POST', host: 'api\\.github\\.com', query: 'a=1.*' }, request)).toBe(true)
    expect(matchesRequest({ method: 'POST', host: 'api\\.vercel\\.com', query: 'a=1.*' }, request)).toBe(false)
  })

  it('a dot matches every character, also a line feed', () => {
    expect(matchesRequest({ body: '{"title":.*}' }, request)).toBe(true)
    expect(matchesRequest({ body: 'a.b' }, { ...request, body: 'a\nb' })).toBe(true)
  })

  it('the headers are lines of `name: value`, sorted by name, each with a line feed', () => {
    expect(headersText(request.headers)).toBe('accept: */*\ncontent-type: application/json\n')
    expect(headersText({})).toBe('')
    expect(matchesRequest({ headers: '(.*\\n)?content-type: application/json\\n.*' }, request)).toBe(true)
  })

  it('no query, no headers and no body are the empty text', () => {
    const bare = { ...request, query: '', headers: {}, body: null }
    expect(matchesRequest({ query: '', headers: '', body: '' }, bare)).toBe(true)
    expect(matchesRequest({ body: '.+' }, bare)).toBe(false)
  })

  it('gives the same answers after more patterns than it keeps compiled', () => {
    for (let i = 0; i < 600; i++) expect(matchesRequest({ path: `/${i}` }, request)).toBe(false)
    expect(matchesRequest({ path: '/repos/.*' }, request)).toBe(true)
  })
})
