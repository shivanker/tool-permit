import { describe, expect, it } from 'vitest'
import { strictParse } from './strict-json.ts'

describe('strictParse', () => {
  it('parses one JSON value', () => {
    expect(strictParse('{"a":1,"b":[true,null,"x"],"c":{"d":2.5}}')).toEqual({
      ok: true,
      value: { a: 1, b: [true, null, 'x'], c: { d: 2.5 } },
    })
    expect(strictParse(' "text" ')).toEqual({ ok: true, value: 'text' })
    expect(strictParse('7')).toEqual({ ok: true, value: 7 })
  })

  it('refuses a key that repeats with different values', () => {
    expect(strictParse('{"to":"a@x.test","to":"b@x.test"}')).toEqual({ ok: false, error: 'repeated_key' })
  })

  it('refuses a key that repeats with equal values', () => {
    expect(strictParse('{"to":"a","to":"a"}')).toEqual({ ok: false, error: 'repeated_key' })
  })

  it('refuses a key that repeats deep inside objects and arrays', () => {
    expect(strictParse('{"params":{"arguments":{"x":{"subject":"a","subject":"b"}}}}')).toEqual({
      ok: false,
      error: 'repeated_key',
    })
    expect(strictParse('[1,{"a":[{"k":1,"k":1}]}]')).toEqual({ ok: false, error: 'repeated_key' })
  })

  it('refuses keys that are equal only after decoding escapes', () => {
    expect(strictParse('{"a":1,"\\u0061":2}')).toEqual({ ok: false, error: 'repeated_key' })
    expect(strictParse('{"\\/":1,"/":2}')).toEqual({ ok: false, error: 'repeated_key' })
  })

  it('allows the same key in different objects', () => {
    expect(strictParse('{"a":{"k":1},"b":{"k":2},"c":[{"k":3},{"k":4}]}').ok).toBe(true)
  })

  it('reads __proto__ as an ordinary key and refuses it twice', () => {
    const result = strictParse('{"__proto__":{"polluted":true}}')
    expect(result.ok).toBe(true)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    if (result.ok) expect(Object.keys(result.value as object)).toEqual(['__proto__'])
    expect(strictParse('{"__proto__":1,"__proto__":1}')).toEqual({ ok: false, error: 'repeated_key' })
  })

  it('parses a batch: refusing batches is the caller\'s job', () => {
    expect(strictParse('[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"ping"}]').ok).toBe(true)
  })

  it.each([
    ['a comment', '{"a":1 /* x */}'],
    ['a line comment', '// x\n{"a":1}'],
    ['a trailing comma in an object', '{"a":1,}'],
    ['a trailing comma in an array', '[1,2,]'],
    ['two values', '{"a":1} {"b":2}'],
    ['a value and text after it', '{"a":1}x'],
    ['empty text', ''],
    ['only spaces', '   '],
    ['NaN', 'NaN'],
    ['Infinity', '{"a":Infinity}'],
    ['single quotes', "{'a':1}"],
    ['a key without quotes', '{a:1}'],
    ['a byte order mark', '﻿{}'],
    ['a control character in a string', '"a\u0001b"'],
    ['an unclosed object', '{"a":1'],
    ['a leading zero', '[01]'],
    ['a hex number', '0x10'],
  ])('refuses %s', (_name, text) => {
    expect(strictParse(text)).toEqual({ ok: false, error: 'invalid_json' })
  })

  it('does not throw on very deep nesting', () => {
    const text = '['.repeat(200_000) + ']'.repeat(200_000)
    expect(() => strictParse(text)).not.toThrow()
  })

  describe('exactIntegerAt: a number decided on its text', () => {
    const at = { exactIntegerAt: [['id'], ['params', 'requestId']] }

    it.each(['0', '7', '-5', '9007199254740991', '-9007199254740991'])('accepts the integer %s', (id) => {
      expect(strictParse(`{"id":${id}}`, at)).toEqual({ ok: true, value: { id: Number(id) } })
    })

    // Each of these becomes a safe integer as a double, or is one written another way.
    it.each(['1.0000000000000001', '1e-400', '1.0', '1e0', '10E-1', '-0', '9007199254740992', '9007199254740993', '1e300', '1.5'])(
      'refuses %s',
      (id) => {
        expect(strictParse(`{"id":${id}}`, at)).toEqual({ ok: false, error: 'inexact_integer' })
        expect(strictParse(`{"params":{"requestId":${id}}}`, at)).toEqual({ ok: false, error: 'inexact_integer' })
      },
    )

    it('checks only the paths it was given', () => {
      expect(strictParse('{"id":1,"params":{"_meta":{"x":1.5},"id":1.5},"other":[1e-400]}', at).ok).toBe(true)
      expect(strictParse('{"id":[1.5],"params":{"requestId":{"id":1.5}}}', at).ok).toBe(true)
      expect(strictParse('{"x":{"id":1.5}}', at).ok).toBe(true)
      // Without the option nothing is checked.
      expect(strictParse('{"id":1.0000000000000001}')).toEqual({ ok: true, value: { id: 1 } })
    })

    it('finds the path again after an earlier value nested deeply', () => {
      const deep = `${'['.repeat(500)}${']'.repeat(500)}`
      expect(strictParse(`{"a":${deep},"params":{"b":{"c":1},"requestId":1.5},"id":2}`, at)).toEqual({ ok: false, error: 'inexact_integer' })
      expect(strictParse(`{"a":${deep},"id":2.5}`, at)).toEqual({ ok: false, error: 'inexact_integer' })
    })
  })

  describe('safeNumbers: no number that JSON.parse could turn into another integer', () => {
    const safe = { safeNumbers: true }

    it.each(['0', '-0', '1.5', '1e3', '9007199254740991', '-9007199254740991', '1e-400', '{"a":[1,{"b":2.25}]}'])('accepts %s', (text) => {
      expect(strictParse(text, safe)).toEqual({ ok: true, value: JSON.parse(text) })
    })

    it.each(['9007199254740992', '9007199254740993', '-9007199254740992', '123456789012345678901234567890', '9007199254740993.0', '1e20', '1e400'])(
      'refuses %s, at the top and at any depth',
      (number) => {
        for (const text of [number, `[${number}]`, `{"a":{"b":[0,{"c":${number}}]}}`]) {
          expect(strictParse(text, safe)).toEqual({ ok: false, error: 'inexact_integer' })
        }
      },
    )

    it('leaves numbers in strings alone, works with exactIntegerAt, and is off by default', () => {
      expect(strictParse('{"a":"9007199254740993"}', safe).ok).toBe(true)
      expect(strictParse('{"id":1.5}', { ...safe, exactIntegerAt: [['id']] })).toEqual({ ok: false, error: 'inexact_integer' })
      expect(strictParse('[9007199254740993]').ok).toBe(true)
    })
  })
})
