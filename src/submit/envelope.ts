// Step 5 of a request: the method list and the strict envelope.
//
// The SDK drops fields it does not know, which would let an agent send a
// field that we ignore and some later code reads. So every method we allow
// has its own Zod schema that refuses unknown fields, at the top level and in
// `params`. `_meta` may hold anything: it is never forwarded to a tool server,
// and the 2026-07-28 revision carries the protocol version, client info and
// capabilities in it (the SDK checks those).
//
// `inputResponses`, `requestState` and `task` are deliberately missing from
// `tools/call`: tool-permit answers no form of its own and runs no tasks, so
// such a field can only be a mistake or an attack.

import * as z from 'zod'

/** The methods this endpoint answers. Everything else is "method not found". */
export const ALLOWED_METHODS = [
  'tools/list',
  'tools/call',
  'server/discover',
  'initialize',
  'notifications/initialized',
  'ping',
  'notifications/cancelled',
] as const

export type AllowedMethod = (typeof ALLOWED_METHODS)[number]

/** A JSON-RPC id: a string, or an integer that a double holds exactly. */
const requestId = z.union([z.string().max(256), z.number().refine((value) => Number.isSafeInteger(value), 'must be a safe integer')])

/** `_meta`: any object. Never forwarded. */
const meta = z.record(z.string(), z.unknown())
const anyObject = z.record(z.string(), z.unknown())

/** Keys that name an object's prototype machinery in JavaScript. */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * True if `value` has a key from PROTOTYPE_KEYS at any depth. JSON.parse
 * makes such a key an ordinary own property, but code that copies objects
 * may not: the installed Zod's record parser, which the SDK runs on
 * `arguments`, silently leaves out an own `__proto__`. An agent could then
 * send a field that one reader sees and another does not. A loop, not
 * recursion, so a deep value cannot run out of stack.
 */
function hasPrototypeKey(value: unknown): boolean {
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const item = stack.pop()
    if (typeof item !== 'object' || item === null) continue
    if (Array.isArray(item)) {
      stack.push(...item)
      continue
    }
    for (const key of Object.keys(item)) {
      if (PROTOTYPE_KEYS.has(key)) return true
      stack.push((item as Record<string, unknown>)[key])
    }
  }
  return false
}


function request(method: AllowedMethod, params: z.ZodType) {
  return z.strictObject({ jsonrpc: z.literal('2.0'), id: requestId, method: z.literal(method), params })
}

function notification(method: AllowedMethod, params: z.ZodType) {
  return z.strictObject({ jsonrpc: z.literal('2.0'), method: z.literal(method), params })
}

/** Params that hold only `_meta`, and may be left out. */
const onlyMeta = z.strictObject({ _meta: meta.optional() }).optional()

const SCHEMAS: Record<AllowedMethod, z.ZodType> = {
  'tools/list': request('tools/list', z.strictObject({ cursor: z.string().max(1024).optional(), _meta: meta.optional() }).optional()),
  'tools/call': request(
    'tools/call',
    z.strictObject({
      name: z.string().min(1).max(256),
      arguments: anyObject.optional(),
      _meta: meta.optional(),
    }),
  ),
  'server/discover': request('server/discover', onlyMeta),
  initialize: request(
    'initialize',
    z.strictObject({
      protocolVersion: z.string().max(64),
      capabilities: anyObject,
      clientInfo: anyObject,
      _meta: meta.optional(),
    }),
  ),
  ping: request('ping', onlyMeta),
  'notifications/initialized': notification('notifications/initialized', onlyMeta),
  'notifications/cancelled': notification(
    'notifications/cancelled',
    z.strictObject({ requestId: requestId.optional(), reason: z.string().max(1024).optional(), _meta: meta.optional() }),
  ),
}

/**
 * A tools/call as our own strict parse read it. The handler uses this, not
 * the SDK's copy of `params`, so the arguments that are checked and stored are
 * exactly the ones the envelope checked.
 */
export interface ToolCallParams {
  name: string
  /** Undefined if the request had none. */
  arguments: Record<string, unknown> | undefined
}

export type EnvelopeResult =
  | { ok: true; method: AllowedMethod; isNotification: boolean; toolCall: ToolCallParams | null }
  /**
   * `code` is the JSON-RPC error code; `message` names fields, never values.
   * `id` is the request's id if it was a valid one, else null.
   */
  | { ok: false; code: number; message: string; id: string | number | null }

/** The request's id, if it is a valid one. Used only to address an error answer. */
function echoableId(body: unknown): string | number | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const parsed = requestId.safeParse((body as { id?: unknown }).id)
  return parsed.success ? parsed.data : null
}

/** Checks one parsed body against the method list and the method's schema. */
export function checkEnvelope(body: unknown): EnvelopeResult {
  const id = echoableId(body)
  if (Array.isArray(body)) return { ok: false, code: -32600, message: 'Invalid Request: batches are not accepted', id: null }
  if (typeof body !== 'object' || body === null) return { ok: false, code: -32600, message: 'Invalid Request: not a JSON-RPC message', id: null }

  const method = (body as { method?: unknown }).method
  if (typeof method !== 'string') return { ok: false, code: -32600, message: 'Invalid Request: no method', id }
  if (!(ALLOWED_METHODS as readonly string[]).includes(method)) return { ok: false, code: -32601, message: 'Method not found', id }

  const allowed = method as AllowedMethod
  const parsed = (SCHEMAS[allowed] as z.ZodType).safeParse(body)
  if (!parsed.success) {
    // The paths of the problems, never the values.
    const paths = parsed.error.issues.slice(0, 5).map((issue) => {
      const where = issue.path.join('.') || 'message'
      // An unknown field's name is the agent's own text; it is shortened, and never logged.
      const keys = issue.code === 'unrecognized_keys' ? issue.keys.slice(0, 5).map((key) => key.slice(0, 64)).join(', ') : ''
      return issue.code === 'unrecognized_keys' ? `${where}: unknown field ${keys}` : `${where}: ${issue.message}`
    })
    const inParams = parsed.error.issues.every((issue) => issue.path[0] === 'params')
    return {
      ok: false,
      code: inParams ? -32602 : -32600,
      message: `${inParams ? 'Invalid params' : 'Invalid Request'}: ${paths.join('; ')}`,
      id,
    }
  }
  let toolCall: ToolCallParams | null = null
  if (allowed === 'tools/call') {
    // The schema above checked these. The values are the ones from body, not
    // zod's output, which is a copy made by the same record parser; for the
    // same reason the prototype keys are looked for here, in body, and not in
    // a zod refinement, which would see the copy.
    const params = (body as { params: { name: string; arguments?: Record<string, unknown> } }).params
    if (hasPrototypeKey(params.arguments)) {
      return { ok: false, code: -32602, message: 'Invalid params: params.arguments: a key named __proto__, constructor or prototype is not accepted', id }
    }
    toolCall = { name: params.name, arguments: params.arguments }
  }
  return { ok: true, method: allowed, isNotification: allowed.startsWith('notifications/'), toolCall }
}
