// Strict JSON: the only way the server reads JSON that an agent sent.
//
// JSON.parse keeps the last of two equal keys ({"to":"a","to":"b"} gives
// "b"), and other parsers keep the first. If we and a tool server read the
// same text differently, the owner could approve one thing and the tool
// server do another. So a key that repeats within one object is refused, at
// any depth and whatever the values, before JSON.parse sees the text.
//
// The text is read twice: jsonc-parser's visitor walks it (comments and
// trailing commas off) and checks the keys; then JSON.parse makes the value.
// Both must accept it. Anything either of them does not like is refused.

import { type JSONVisitor, visit } from 'jsonc-parser'

export type StrictParseResult =
  | { ok: true; value: unknown }
  /** `error` is a short code, safe to show: it never holds the text. */
  | { ok: false; error: 'invalid_json' | 'repeated_key' | 'inexact_integer' }

export interface StrictParseOptions {
  /**
   * Paths of object keys, from the top, where a number must be an exact
   * integer, for example `[['id']]` for a JSON-RPC id. The number's source
   * text decides, not the value JSON.parse makes of it: `1.0000000000000001`
   * and `1e-400` become safe integers as doubles, so only text of the form
   * `0` or `-?[1-9][0-9]*` within ±(2^53 - 1) passes. Otherwise the result
   * is `inexact_integer`. A value at such a path that is not a number is
   * left to the caller.
   */
  exactIntegerAt?: readonly (readonly string[])[]
  /**
   * True to refuse, anywhere in the text, a number beyond ±(2^53 - 1), by its
   * source text, with `inexact_integer`. JSON.parse would round such an
   * integer to another one. A number that large is refused however it is
   * written (`1e20` too), because its canonical form is written as an integer.
   */
  safeNumbers?: boolean
}

/** The text of an integer that a double holds exactly. `-0` is not one: it would come back as 0. */
function isExactIntegerText(text: string): boolean {
  return /^(0|-?[1-9][0-9]{0,15})$/.test(text) && Number.isSafeInteger(Number(text))
}

/**
 * Parses `text` as exactly one JSON value. Refuses a key that repeats within
 * one object (keys are compared after decoding escapes, so "a" and "a"
 * are the same key), comments, trailing commas, empty text, two values, and
 * anything JSON.parse refuses. StrictParseOptions can refuse more.
 * Never throws.
 */
export function strictParse(text: string, options: StrictParseOptions = {}): StrictParseResult {
  // One Set of keys for each object that is open, innermost last. A Set, not
  // a plain object, so a key such as "__proto__" is just a string.
  const open: Set<string>[] = []
  // Where the visitor is: one entry per open object or array, the object's
  // current key, or null in an array. Kept only as deep as the deepest path
  // in exactIntegerAt, so a deeply nested value costs nothing more.
  const exactAt = options.exactIntegerAt ?? []
  const pathDepth = Math.max(0, ...exactAt.map((wanted) => wanted.length))
  const path: (string | null)[] = []
  let depth = 0
  let invalid = false
  let repeated = false
  let inexact = false

  const enter = () => {
    if (depth < pathDepth) path.push(null)
    depth += 1
  }
  const leave = () => {
    depth -= 1
    if (depth < pathDepth) path.pop()
  }

  const visitor: JSONVisitor = {
    onObjectBegin: () => {
      open.push(new Set())
      enter()
    },
    onObjectEnd: () => {
      open.pop()
      leave()
    },
    onArrayBegin: enter,
    onArrayEnd: leave,
    onObjectProperty: (property) => {
      const keys = open[open.length - 1]
      if (keys === undefined) {
        invalid = true
        return
      }
      if (keys.has(property)) repeated = true
      keys.add(property)
      // The value that follows is at this key.
      if (depth <= pathDepth) path[depth - 1] = property
    },
    onLiteralValue: (value, offset, length) => {
      if (typeof value !== 'number') return
      if (options.safeNumbers === true && Math.abs(Number(text.slice(offset, offset + length))) > Number.MAX_SAFE_INTEGER) inexact = true
      if (depth === 0 || depth > pathDepth) return
      const here = exactAt.some((wanted) => wanted.length === depth && wanted.every((key, index) => path[index] === key))
      if (here && !isExactIntegerText(text.slice(offset, offset + length))) inexact = true
    },
    // Comments are disallowed below, so this is only a second guard.
    onComment: () => {
      invalid = true
    },
    // Every parse error refuses the text, also those that jsonc-parser
    // would recover from.
    onError: () => {
      invalid = true
    },
  }

  try {
    visit(text, visitor, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false })
  } catch {
    // For example a nesting so deep that the visitor runs out of stack.
    return { ok: false, error: 'invalid_json' }
  }
  if (invalid) return { ok: false, error: 'invalid_json' }
  if (repeated) return { ok: false, error: 'repeated_key' }
  if (inexact) return { ok: false, error: 'inexact_integer' }

  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false, error: 'invalid_json' }
  }
}
