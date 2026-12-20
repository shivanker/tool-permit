// The `request` tool of the kinds that use a stored key: one HTTPS request to
// the service's API, in a normalised form.
//
// parseRequest() turns what an agent gives into `{ method, host, path, query,
// headers, body }`. That one value is stored, hashed, shown on the card,
// matched by rules, and sent, so each request has one spelling as far as we
// can give it one, and anything that two readers could read differently is
// refused. parseRequest() accepts its own output and returns it unchanged:
// the claim reads the stored arguments through it again.
//
// An error names the field and never holds a value. See docs/design.md, "The
// `request` tool".

import * as z from 'zod'
import { awsSigning } from './aws.ts'
import { canonicalJson } from './hash.ts'
import { strictParse } from './strict-json.ts'

/** The name of the tool. Only the kinds that use a stored key have it. */
export const REQUEST_TOOL = 'request'

export const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

const MAX_PATH_CHARS = 2048
const MAX_QUERY_CHARS = 4096
const MAX_HEADER_CHARS = 256
const MAX_BODY_BYTES = 64 * 1024

/** A request as it is stored, shown, matched and sent. A type, not an interface, so it is also a Record. */
export type NormalisedRequest = {
  method: (typeof METHODS)[number]
  host: string
  /** With its leading `/`, and without the query. */
  path: string
  /** Without the `?`. Empty for none. */
  query: string
  /** Lower-case names, from the kind's list. */
  headers: Record<string, string>
  body: string | null
}

/** What a kind's requests may be. */
export interface RequestShape {
  /** `bearer`: the token goes into the Authorization header. `sigv4`: the request is signed for AWS. */
  scheme: 'bearer' | 'sigv4'
  /** The only host, or null for AWS, where the request names one and awsSigning() decides. */
  host: string | null
  /** The headers an agent may set, in lower case. */
  headers: readonly string[]
}

/** True if a request of this kind may go to `host`. */
export function isHostOf(shape: RequestShape, host: string): boolean {
  return shape.host === null ? awsSigning(host) !== null : host === shape.host
}

const AWS_HOST_TEXT = '<service>.<region>.amazonaws.com, or iam, sts, route53, cloudfront or organizations directly under amazonaws.com'

/** The strict schema of what an agent gives. */
export function requestSchema(shape: RequestShape) {
  return z.strictObject({
    method: z.enum(METHODS),
    host:
      shape.host === null
        ? z.string().refine((host) => isHostOf(shape, host), `must be ${AWS_HOST_TEXT}`).describe(`The host: ${AWS_HOST_TEXT}.`)
        : z.literal(shape.host).optional().describe('May be left out.'),
    path: z
      .string()
      .describe('The path, starting with "/". Anything but letters, digits and -._~!$&\'()*+,;=:@ must be percent-encoded. May carry the query after a "?".'),
    query: z.string().optional().describe('The query string without the "?", percent-encoded. Not if the path carries one.'),
    headers: z.record(z.string(), z.string()).optional().describe(`Only these may be set: ${shape.headers.join(', ')}.`),
    body: z
      .string()
      .nullable()
      .optional()
      .describe('The body as text, at most 64 KiB. Needs a content-type header, of JSON or application/x-www-form-urlencoded. Not with GET or HEAD. For a JSON body, use json instead.'),
    json: z.unknown().optional().describe('The body as a JSON value, in place of body. Sets content-type to application/json unless you give another JSON type.'),
  })
}

export type ParsedRequest = { ok: true; value: NormalisedRequest } | { ok: false; error: string }

/** A request that is refused. The message names the field, never a value. */
class Refusal extends Error {}

/** The path's characters: those that may stand for themselves, and escapes. */
const PATH = /^\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*$/
/** The query's. No apostrophe: in a query a URL parser rewrites it to %27. */
const QUERY = /^(?:[A-Za-z0-9\-._~!$&()*+,;=:@/?]|%[0-9A-Fa-f]{2})*$/
/**
 * The query for AWS: name=value pairs in which only unreserved characters
 * stand for themselves, because the signer builds its own form of the query
 * from the pairs, and a `+` means a space to some readers only.
 */
const AWS_UNIT = '(?:[A-Za-z0-9\\-._~]|%[0-9A-Fa-f]{2})'
const AWS_PAIR = `${AWS_UNIT}+(?:=${AWS_UNIT}*)?`
const AWS_QUERY = new RegExp(`^(?:${AWS_PAIR}(?:&${AWS_PAIR})*)?$`)
const UNRESERVED = /^[A-Za-z0-9\-._~]$/

/** One spelling for each escape: a character that needs none stands for itself, and the others have upper-case digits. */
function normaliseEscapes(text: string): string {
  return text.replace(/%[0-9A-Fa-f]{2}/g, (escape) => {
    const character = String.fromCharCode(Number.parseInt(escape.slice(1), 16))
    return UNRESERVED.test(character) ? character : escape.toUpperCase()
  })
}

function normalisePath(text: string): string {
  if (text.length > MAX_PATH_CHARS) throw new Refusal(`path: must be at most ${MAX_PATH_CHARS} characters`)
  if (!PATH.test(text)) throw new Refusal('path: must start with "/" and hold only URL path characters; escape anything else as %XX')
  const path = normaliseEscapes(text)
  // Where one reader sees a separator or an end and another does not.
  if (/%(?:2F|5C|7F|[01][0-9A-F])/.test(path)) throw new Refusal('path: must not hold an escaped slash, backslash or control character')
  if (path.includes('//')) throw new Refusal('path: must not have an empty segment')
  if (path.split('/').some((segment) => segment === '.' || segment === '..')) throw new Refusal('path: must not have a "." or ".." segment')
  return path
}

/** A query, or a form body, which has the same form. The order of the pairs is kept. */
function normaliseQuery(field: 'query' | 'body', text: string, shape: RequestShape): string {
  if (shape.scheme === 'sigv4') {
    if (!AWS_QUERY.test(text)) {
      throw new Refusal(`${field}: must be name=value pairs joined by "&", in which only letters, digits and -._~ stand for themselves; escape anything else as %XX`)
    }
  } else if (!QUERY.test(text)) {
    throw new Refusal(`${field}: must hold only URL query characters; escape anything else, also an apostrophe, as %XX`)
  }
  // An empty pair would not show on the card, so `a&&b` and `a&b` would look the same there.
  if (text !== '' && text.split('&').includes('')) throw new Refusal(`${field}: has an empty pair; remove the extra "&"`)
  return normaliseEscapes(text)
}

function normaliseHeaders(given: Record<string, string>, shape: RequestShape): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [givenName, value] of Object.entries(given)) {
    const name = givenName.toLowerCase()
    if (!shape.headers.includes(name)) throw new Refusal(`headers: only these may be set: ${shape.headers.join(', ')}`)
    if (Object.hasOwn(headers, name)) throw new Refusal(`headers: ${name} is there twice`)
    if (!/^[\x20-\x7e]*$/.test(value) || value.length > MAX_HEADER_CHARS) {
      throw new Refusal(`headers: ${name} must be visible ASCII and spaces, at most ${MAX_HEADER_CHARS} characters`)
    }
    headers[name] = value.trim()
  }
  return headers
}

/** The content type without its parameters. */
const essence = (contentType: string): string => (contentType.split(';', 1)[0] as string).trim().toLowerCase()
const isJsonType = (type: string): boolean => /^application\/(?:json|[^\s/]+\+json|x-amz-json-1\.[01])$/.test(type)

function normaliseBody(text: string, contentType: string, shape: RequestShape): string {
  const checkSize = (body: string) => {
    if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) throw new Refusal('body: must be at most 64 KiB')
  }
  checkSize(text)
  const type = essence(contentType)
  if (type === 'application/x-www-form-urlencoded') return normaliseQuery('body', text, shape)
  // A body of another type would be stored as given, and a rule's pattern
  // could then be dodged with a spelling that the service still reads.
  if (!isJsonType(type)) throw new Refusal('body: its content-type must be JSON or application/x-www-form-urlencoded')

  const read = strictParse(text, { safeNumbers: true })
  if (!read.ok) {
    const why = { invalid_json: 'is not valid JSON', repeated_key: 'has a key twice in one object', inexact_integer: 'has a number beyond 2^53 - 1; send it as a string' }
    throw new Refusal(`body: ${why[read.error]}`)
  }
  const canonical = canonicalBody(read.value)
  // The canonical form of a number can be longer than what was given.
  checkSize(canonical)
  return canonical
}

function canonicalBody(value: unknown): string {
  try {
    return canonicalJson(value)
  } catch {
    // For example a lone surrogate, or a nesting that runs out of stack.
    throw new Refusal('body: cannot be written as JSON')
  }
}

/** Checks and normalises one request of a kind. `schema` is the kind's requestSchema(). */
export function parseRequest(shape: RequestShape, schema: ReturnType<typeof requestSchema>, args: unknown): ParsedRequest {
  const checked = schema.safeParse(args)
  if (!checked.success) {
    const problems = checked.error.issues.map((issue) => `${issue.path[0]?.toString() ?? 'arguments'}: ${issue.message}`)
    return { ok: false, error: problems.slice(0, 5).join('; ') }
  }
  try {
    return { ok: true, value: normalise(shape, checked.data) }
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, error: error.message }
    throw error
  }
}

function normalise(shape: RequestShape, given: z.infer<ReturnType<typeof requestSchema>>): NormalisedRequest {
  const { method } = given
  const host = given.host ?? (shape.host as string)

  const mark = given.path.indexOf('?')
  if (mark !== -1 && given.query !== undefined) throw new Refusal('query: give it in the path or in query, not in both')
  const path = normalisePath(mark === -1 ? given.path : given.path.slice(0, mark))
  const queryText = mark === -1 ? (given.query ?? '') : given.path.slice(mark + 1)
  if (queryText.length > MAX_QUERY_CHARS) throw new Refusal(`query: must be at most ${MAX_QUERY_CHARS} characters`)
  const query = normaliseQuery('query', queryText, shape)

  const headers = normaliseHeaders(given.headers ?? {}, shape)

  let text = given.body ?? null
  if (given.json !== undefined) {
    if (text !== null) throw new Refusal('json: give body or json, not both')
    headers['content-type'] ??= 'application/json'
    if (!isJsonType(essence(headers['content-type']))) throw new Refusal('json: needs a JSON content-type')
    text = canonicalBody(given.json)
  }
  let body: string | null = null
  if (text !== null) {
    if (method === 'GET' || method === 'HEAD') throw new Refusal('body: not with GET or HEAD')
    const contentType = headers['content-type']
    if (contentType === undefined) throw new Refusal('body: needs a content-type header')
    body = normaliseBody(text, contentType, shape)
  }

  // The last check: Node's URL, which may read the text in its own way, must
  // read back exactly these parts.
  const search = query === '' ? '' : `?${query}`
  const url = new URL(`https://${host}${path}${search}`)
  if (url.host !== host || url.pathname !== path || url.search !== search || url.username !== '' || url.password !== '' || url.hash !== '') {
    throw new Refusal('path: does not read back as the same URL')
  }
  return { method, host, path, query, headers, body }
}
