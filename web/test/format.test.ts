// Tests of the pure display logic. Run with `npm test`: Node strips the types.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Argument } from '../src/api.ts'
import { shownArgument } from '../src/format.ts'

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
  assert.equal(shownArgument({ key: '', kind: 'array', text: '[1]' }).label, '(all arguments)')
  assert.equal(shownArgument({ key: 'to', kind: 'string', text: 'x' }).label, 'to')
})
