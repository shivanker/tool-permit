// Display logic that does not need React: marking characters that the owner
// could not otherwise tell apart, times, and the shape of a mail card.
// The marking (`reveal`) is the same as in rust-v1, and its tests carry over.

import type { RuleAction } from './api'

/** What a rule can say, in the app's words. */
export const ACTIONS: { value: RuleAction; label: string }[] = [
  { value: 'ask', label: 'Ask me' },
  { value: 'allow', label: 'Allow' },
  { value: 'deny', label: 'Deny' },
]

// Characters that show as nothing or that reorder the text around them:
// control and format characters (zero-width, bidirectional, tag characters),
// line separators, and characters that look like blank space or change the
// character before them without showing.
const INVISIBLE =
  /[\p{Cc}\p{Cf}\p{Variation_Selector}\u034f\u115f\u1160\u17b4\u17b5\u180e\u2028\u2029\u2800\u3164\uffa0]/u

// The brackets of a marker. When the text itself has one, it is shown as a
// code point too, so text can never look like a marker.
const MARKER_BRACKET = /[\u27e6\u27e7]/u

// Letters of the scripts that have letters that look like Latin ones, such
// as the Cyrillic а in "pаypal.com".
const LOOKALIKE = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}]/u

// A word: letters, digits and the characters of addresses and names. In
// raw JSON, the quotes split the keys from the values.
const WORD = /([\p{L}\p{M}\p{N}@._\/:+%-]+)/u

// A word in which look-alike letters are shown: it has Latin letters, or it
// looks like an address (a letter or digit, then @ . / or :, then another).
const ADDRESS_LIKE = /\p{Script=Latin}|[\p{L}\p{N}][@./:][\p{L}\p{N}]/u

function marker(char: string): string {
  const code = char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0')
  return `⟦U+${code}⟧`
}

/**
 * Shows the characters that the owner could not otherwise tell apart, as
 * their code points, so two different values never look the same:
 * - characters that show as nothing, or that reorder the text (bidirectional
 *   controls must not reorder what the owner reads);
 * - tabs, and spaces other than U+0020;
 * - spaces and line breaks at the start or the end;
 * - letters that are a styled form of another (fullwidth, mathematical);
 * - in a word with Latin letters, or a word that looks like an address,
 *   letters from scripts that have look-alikes of Latin letters;
 * - the brackets of a marker, so that text cannot imitate one.
 * Line breaks inside the text stay line breaks.
 */
export function reveal(text: string): string {
  const leading = /^\s*/u.exec(text)?.[0] ?? ''
  const rest = text.slice(leading.length)
  const trailing = /\s*$/u.exec(rest)?.[0] ?? ''
  const middle = rest.slice(0, rest.length - trailing.length)
  const shown = middle
    .split(WORD)
    .map((part, index) => {
      // With a capture group, `split` puts the words at the odd indexes.
      const lookalikes = index % 2 === 1 && ADDRESS_LIKE.test(part)
      return [...part].map((char) => shownChar(char, lookalikes)).join('')
    })
    .join('')
  return [...leading].map(marker).join('') + shown + [...trailing].map(marker).join('')
}

function shownChar(char: string, lookalikes: boolean): string {
  if (char === ' ' || char === '\n') return char
  if (/\s/u.test(char) || INVISIBLE.test(char) || MARKER_BRACKET.test(char)) return marker(char)
  // A compatibility form, such as a fullwidth or bold letter. Compared with
  // NFC, so that letters that only decompose (as in Devanagari) stay.
  if (/[\p{L}\p{N}]/u.test(char) && char.normalize('NFKC') !== char.normalize('NFC')) {
    return marker(char)
  }
  return lookalikes && LOOKALIKE.test(char) ? marker(char) : char
}

/** `reveal` for a value that the card shows as one line of several: a line break in it must not look like the next line. */
export function revealLine(text: string): string {
  return reveal(text).replaceAll('\n', marker('\n'))
}

/** Whether `reveal` showed a character of this text as its code point. */
export function hasCodePoint(text: string): boolean {
  return /⟦U\+[0-9A-F]{4,6}⟧/.test(text)
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' })

/** A short age such as "3 min ago", from an RFC 3339 time. */
export function ago(time: string, now: number): string {
  // `now` updates every few seconds, so a new request can look a little
  // younger than zero. Show it as now.
  const seconds = Math.min(0, Math.round((Date.parse(time) - now) / 1000))
  const abs = Math.abs(seconds)
  if (abs < 45) return relative.format(seconds, 'second')
  if (abs < 45 * 60) return relative.format(Math.round(seconds / 60), 'minute')
  if (abs < 22 * 3600) return relative.format(Math.round(seconds / 3600), 'hour')
  return relative.format(Math.round(seconds / 86400), 'day')
}

export function dateTime(time: string): string {
  return new Date(time).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
  })
}

/** A JSON value as readable text: strings as they are, other values as JSON. */
export function show(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

/** A size such as "256 bytes", "4 KiB" or "1.9 MiB". */
export function byteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  const [value, unit] =
    bytes < 1024 * 1024 ? [bytes / 1024, 'KiB'] : [bytes / (1024 * 1024), 'MiB']
  return `${Number(value.toFixed(1))} ${unit}`
}

/** A time ahead such as "in 12 min", or "now" when it has passed. */
export function until(time: string, now: number): string {
  const seconds = Math.max(0, Math.round((Date.parse(time) - now) / 1000))
  if (seconds < 45) return relative.format(seconds, 'second')
  if (seconds < 45 * 60) return relative.format(Math.round(seconds / 60), 'minute')
  if (seconds < 22 * 3600) return relative.format(Math.round(seconds / 3600), 'hour')
  return relative.format(Math.round(seconds / 86400), 'day')
}

/** The arguments of a `mail` card: what the server's catalogue lets through. */
export interface Mail {
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  body: string
}

const MAIL_KEYS = new Set(['to', 'cc', 'bcc', 'subject', 'body'])

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * The arguments as a mail, or null if they have any other shape. Null makes
 * the card show the raw arguments: a field this app does not know about would
 * otherwise be sent without the owner seeing it, so any extra key, wrong type
 * or missing field counts as "not a mail".
 */
export function parseMail(args: unknown): Mail | null {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null
  const record = args as Record<string, unknown>
  if (Object.keys(record).some((key) => !MAIL_KEYS.has(key))) return null
  const { to, cc, bcc, subject, body } = record
  if (!isStringList(to) || to.length === 0) return null
  if (cc !== undefined && !isStringList(cc)) return null
  if (bcc !== undefined && !isStringList(bcc)) return null
  if (typeof subject !== 'string' || typeof body !== 'string') return null
  return { to, cc: cc ?? [], bcc: bcc ?? [], subject, body }
}

/** The arguments of a `request` card: the request as it is sent. */
export interface HttpRequest {
  method: string
  host: string
  path: string
  /** Escaped, without the `?`. Empty for none. */
  query: string
  headers: Record<string, string>
  body: string | null
}

const REQUEST_KEYS = ['method', 'host', 'path', 'query', 'headers', 'body']

/** The arguments as a request, or null if they have any other shape, for the same reason as in parseMail. */
export function parseHttpRequest(args: unknown): HttpRequest | null {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null
  const keys = Object.keys(args)
  if (keys.length !== REQUEST_KEYS.length || !REQUEST_KEYS.every((key) => keys.includes(key))) return null
  const { method, host, path, query, headers, body } = args as Record<string, unknown>
  if (![method, host, path, query].every((value) => typeof value === 'string')) return null
  if (typeof headers !== 'object' || headers === null || !isStringList(Object.values(headers)) || Array.isArray(headers)) return null
  if (body !== null && typeof body !== 'string') return null
  return args as HttpRequest
}

/** The pairs of a query, each as it is sent and unescaped for reading. One that cannot be unescaped reads as it is sent. */
export function queryPairs(query: string): { sent: string; read: string }[] {
  if (query === '') return []
  return query.split('&').map((sent) => {
    try {
      return { sent, read: decodeURIComponent(sent) }
    } catch {
      return { sent, read: sent }
    }
  })
}

/** A JSON body indented for reading, or null if the body is not JSON. The server sends only bodies that read back the same. */
export function indentedJson({ headers, body }: HttpRequest): string | null {
  if (body === null || !/^application\/(json|[^;]+\+json|x-amz-json-1\.[01])\s*(;|$)/i.test(headers['content-type'] ?? '')) return null
  try {
    return JSON.stringify(JSON.parse(body), null, 2)
  } catch {
    return null
  }
}

/**
 * Whether a JSON value holds a number. The browser parsed the API's JSON, and
 * a JavaScript number cannot hold every number an agent can send, so the raw
 * view warns when a number may have been rounded.
 */
export function hasNumber(value: unknown): boolean {
  if (typeof value === 'number') return true
  if (Array.isArray(value)) return value.some(hasNumber)
  if (typeof value === 'object' && value !== null) return Object.values(value).some(hasNumber)
  return false
}
