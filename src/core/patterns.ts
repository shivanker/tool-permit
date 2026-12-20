// The patterns in rules: which requests a rule with patterns matches.
//
// An owner's pattern runs on text that an agent chose, so it is never run by
// Node's own regular expressions, whose time can grow exponentially with the
// text. `re2js` is a port of RE2: no backtracking, time linear in the text,
// and no look-around or back-references, which it refuses when it compiles.
// See docs/design.md, "Rules with patterns".

import { RE2JS } from 're2js'
import type { NormalisedRequest } from './request.ts'

/** The parts of a request that a pattern can be for. The short ones first: matching stops at the first that differs. */
export const MATCH_FIELDS = ['method', 'host', 'path', 'query', 'headers', 'body'] as const
export type MatchField = (typeof MATCH_FIELDS)[number]

/** The patterns of a rule, at least one. Each must match the whole of its part. */
export type Match = Partial<Record<MatchField, string>>

export const MAX_PATTERN_CHARS = 512

/** Compiled patterns, the least recently used first. More than the rules of one connection need. */
const compiled = new Map<string, RE2JS>()
const MAX_COMPILED = 500

/** Throws if RE2 refuses the pattern. */
function compile(pattern: string): RE2JS {
  const expression = compiled.get(pattern) ?? RE2JS.compile(pattern, RE2JS.DOTALL)
  compiled.delete(pattern)
  compiled.set(pattern, expression)
  if (compiled.size > MAX_COMPILED) compiled.delete(compiled.keys().next().value as string)
  return expression
}

/** Checks the `match` of a rule. `error` names the field and never holds the pattern. */
export function checkMatch(value: unknown): { ok: true; match: Match } | { ok: false; error: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, error: 'match: must be an object' }
  const entries = Object.entries(value)
  if (entries.length === 0) return { ok: false, error: `match: needs at least one of ${MATCH_FIELDS.join(', ')}` }
  for (const [field, pattern] of entries) {
    if (!(MATCH_FIELDS as readonly string[]).includes(field)) return { ok: false, error: `match: may hold only ${MATCH_FIELDS.join(', ')}` }
    if (typeof pattern !== 'string') return { ok: false, error: `match.${field}: must be text` }
    if (pattern.length > MAX_PATTERN_CHARS) return { ok: false, error: `match.${field}: must be at most ${MAX_PATTERN_CHARS} characters` }
    try {
      compile(pattern)
    } catch {
      return { ok: false, error: `match.${field}: is not a pattern that RE2 accepts (look-around and back-references are not supported)` }
    }
  }
  return { ok: true, match: value as Match }
}

/** The headers as a pattern sees them: a line `name: value` and a line feed each, sorted by name. */
export function headersText(headers: Record<string, string>): string {
  return Object.keys(headers)
    .sort()
    .map((name) => `${name}: ${headers[name]}\n`)
    .join('')
}

/** True if each pattern of `match` matches the whole of its part of the request. Throws for a pattern that does not compile. */
export function matchesRequest(match: Match, request: NormalisedRequest): boolean {
  return MATCH_FIELDS.every((field) => {
    const pattern = match[field]
    if (pattern === undefined) return true
    const text = field === 'headers' ? headersText(request.headers) : (request[field] ?? '')
    return compile(pattern).matcher(text).matches()
  })
}
