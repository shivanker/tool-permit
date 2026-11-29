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
  | { ok: false; error: 'invalid_json' | 'repeated_key' }

/**
 * Parses `text` as exactly one JSON value. Refuses a key that repeats within
 * one object (keys are compared after decoding escapes, so "a" and "a"
 * are the same key), comments, trailing commas, empty text, two values, and
 * anything JSON.parse refuses. Never throws.
 */
export function strictParse(text: string): StrictParseResult {
  // One Set of keys for each object that is open, innermost last. A Set, not
  // a plain object, so a key such as "__proto__" is just a string.
  const open: Set<string>[] = []
  let invalid = false
  let repeated = false

  const visitor: JSONVisitor = {
    onObjectBegin: () => {
      open.push(new Set())
    },
    onObjectEnd: () => {
      open.pop()
    },
    onObjectProperty: (property) => {
      const keys = open[open.length - 1]
      if (keys === undefined) {
        invalid = true
        return
      }
      if (keys.has(property)) repeated = true
      keys.add(property)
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

  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false, error: 'invalid_json' }
  }
}
