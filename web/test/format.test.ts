// Tests of the pure display logic. Run with `npm test`: Node strips the types.
// The cases of `reveal` are those of rust-v1: they protect guarantee 20's
// marking of invisible and look-alike characters.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { byteSize, hasCodePoint, hasNumber, parseMail, reveal } from '../src/format.ts'

test('characters that cannot be seen are shown as their code points', () => {
  assert.equal(reveal('pay\u200bpal'), 'pay⟦U+200B⟧pal')
  assert.equal(reveal('a\u202eb'), 'a⟦U+202E⟧b')
  assert.equal(reveal('\u{e0041}'), '⟦U+E0041⟧')
  assert.equal(reveal('tag\ufe0f'), 'tag⟦U+FE0F⟧')
  assert.equal(reveal('line one\nline\ttwo'), 'line one\nline⟦U+0009⟧two')
  assert.equal(reveal('plain text, with ünïcode'), 'plain text, with ünïcode')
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

test('spaces and line breaks at the edges are shown, and inside they stay', () => {
  assert.equal(reveal(' a b \n'), '⟦U+0020⟧a b⟦U+0020⟧⟦U+000A⟧')
  assert.equal(reveal('line one\nline two'), 'line one\nline two')
  assert.equal(reveal('   '), '⟦U+0020⟧⟦U+0020⟧⟦U+0020⟧')
  assert.equal(reveal(''), '')
})

test('sizes are shown in bytes, KiB or MiB', () => {
  assert.equal(byteSize(256), '256 bytes')
  assert.equal(byteSize(4096), '4 KiB')
  assert.equal(byteSize(1536), '1.5 KiB')
  assert.equal(byteSize(1_992_294), '1.9 MiB')
  assert.equal(byteSize(2 * 1024 * 1024), '2 MiB')
})

test('text cannot imitate a marker', () => {
  assert.equal(reveal('⟦U+200B⟧'), '⟦U+27E6⟧U+200B⟦U+27E7⟧')
  assert.notEqual(reveal('key\tpart'), reveal('key part'))
})

// ---- The shape of a mail card ----------------------------------------------

test('arguments of the catalogue shape are a mail, with cc and bcc filled in', () => {
  assert.deepEqual(parseMail({ to: ['a@example.com'], subject: 's', body: 'b' }), {
    to: ['a@example.com'],
    cc: [],
    bcc: [],
    subject: 's',
    body: 'b',
  })
  assert.deepEqual(
    parseMail({ to: ['a@x.org'], cc: ['c@x.org'], bcc: ['d@x.org'], subject: '', body: '' }),
    { to: ['a@x.org'], cc: ['c@x.org'], bcc: ['d@x.org'], subject: '', body: '' },
  )
})

test('anything else is not a mail, so the card shows it raw', () => {
  const ok = { to: ['a@example.com'], subject: 's', body: 'b' }
  for (const other of [
    null,
    'text',
    [ok],
    { ...ok, htmlBody: '<b>x</b>' },
    { ...ok, attachments: [] },
    { ...ok, to: [] },
    { ...ok, to: 'a@example.com' },
    { ...ok, to: ['a@example.com', 5] },
    { ...ok, cc: 'c@example.com' },
    { ...ok, bcc: [null] },
    { ...ok, subject: undefined },
    { to: ok.to, body: 'b' },
    { ...ok, body: 42 },
  ]) {
    assert.equal(parseMail(other), null, JSON.stringify(other))
  }
})

test('a number anywhere in the arguments is noticed', () => {
  assert.equal(hasNumber({ a: [{ b: 1 }] }), true)
  assert.equal(hasNumber({ a: ['1'], b: null, c: true }), false)
})

test('hasCodePoint finds the marks that reveal makes, and only those', () => {
  assert.equal(hasCodePoint(reveal('a\u200bb')), true)
  assert.equal(hasCodePoint(reveal('plain')), false)
  assert.equal(hasCodePoint(reveal('U+200B')), false)
})
