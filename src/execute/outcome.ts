// Turns what the tool server answered (or the error the SDK threw) into an
// Outcome. The rules are in docs/design.md, "What counts as failed, and what
// as unknown", and "Google's confirmation form".
//
// `failed` means that nothing can have been sent, and the cases are an
// allow-list. Everything that is not on the list is `unknown`: the mail may
// have gone out. Pure functions, so each rule has a unit test.

import { ProtocolError, SdkError, SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client'
import type { Confirmation, Outcome, ToolResult } from '../core/types.ts'
import { type Attempt, NotSentError, RedirectRefusedError } from './fetch.ts'
import { DeadlineError, ResponseTooLargeError } from './http.ts'

/** The key of Google's form, and of the answer. */
export const CONFIRMATION_KEY = 'approval_choice'
/** The only choice tool-permit ever sends. "Always allow" must not be reachable by any path. */
export const ALLOW_ONCE = 'ALLOW_ONCE'

/**
 * JSON-RPC errors that refuse the request itself, so the tool did not run:
 * unknown method or tool, invalid params, a header mismatch, a missing client
 * capability, an unsupported protocol version.
 */
const FAILED_RPC_CODES = new Set([-32601, -32602, -32020, -32021, -32022])

/**
 * Google's reasons, in `_meta["google.com/error"]`, that mean the action did
 * not run. A Map, not a plain object: the reason is text from the tool
 * server, and a plain object would also "find" inherited names such as
 * `__proto__` or `constructor`.
 */
const FAILED_GOOGLE_REASONS = new Map([
  ['UserDeniedAction', 'user_denied'],
  ['AdminPolicyBlock', 'admin_policy_block'],
])
/** The ErrorInfo domain of Google's MCP servers. A reason under another domain means something else. */
const GOOGLE_MCP_DOMAIN = 'mcp.googleapis.com'

/** Thrown by the token store when a sign-in would be needed: the refresh failed. */
export class ReauthRequiredError extends Error {
  constructor() {
    super('a new sign-in is needed')
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Google's confirmation form, if the result is exactly that form: one input
 * request, keyed `approval_choice`, of method `elicitation/create` and mode
 * `form`, asking for one string property `approval_choice` whose enum
 * contains ALLOW_ONCE, with that property and nothing else required; and a
 * non-empty string `requestState`, which Google's flow always carries (the
 * retry must send it back). Anything else is null, and the call becomes
 * `unknown`.
 */
export function parseConfirmation(result: Record<string, unknown>): Confirmation | null {
  const requests = result.inputRequests
  if (!isObject(requests)) return null
  const keys = Object.keys(requests)
  if (keys.length !== 1 || keys[0] !== CONFIRMATION_KEY) return null
  const request = requests[CONFIRMATION_KEY]
  if (!isObject(request) || request.method !== 'elicitation/create') return null
  const params = request.params
  if (!isObject(params) || params.mode !== 'form' || typeof params.message !== 'string') return null
  const schema = params.requestedSchema
  if (!isObject(schema) || schema.type !== 'object' || !isObject(schema.properties)) return null
  const properties = Object.keys(schema.properties)
  if (properties.length !== 1 || properties[0] !== CONFIRMATION_KEY) return null
  // Exactly one required field: a form that also requires something else
  // asks for an answer that tool-permit does not give.
  if (!Array.isArray(schema.required) || schema.required.length !== 1 || schema.required[0] !== CONFIRMATION_KEY) return null
  const property = schema.properties[CONFIRMATION_KEY]
  if (!isObject(property) || property.type !== 'string' || !Array.isArray(property.enum)) return null
  if (!property.enum.every((value) => typeof value === 'string')) return null
  const index = property.enum.indexOf(ALLOW_ONCE)
  if (index === -1) return null
  const names = Array.isArray(property.enumNames) ? property.enumNames : []
  const label = names[index]
  if (typeof result.requestState !== 'string' || result.requestState === '') return null
  return {
    key: CONFIRMATION_KEY,
    message: params.message,
    question: typeof property.title === 'string' ? property.title : '',
    allowLabel: typeof label === 'string' && label !== '' ? label : 'Allow once',
    requestState: result.requestState,
  }
}

/**
 * The single ErrorInfo in Google's `_meta["google.com/error"]` as
 * { reason, domain }, or null.
 */
function googleErrorInfo(meta: unknown): { reason: string; domain: unknown } | null {
  if (!isObject(meta)) return null
  const error = meta['google.com/error']
  if (!isObject(error) || !Array.isArray(error.details)) return null
  const infos = error.details.filter(
    (detail): detail is Record<string, unknown> => isObject(detail) && detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo',
  )
  // Two ErrorInfos that may disagree are not something we understand.
  if (infos.length !== 1) return null
  const info = infos[0]!
  return typeof info.reason === 'string' ? { reason: info.reason, domain: info.domain } : null
}

/** The `failed` error for an error result, if Google's ErrorInfo says the action did not run; else null. */
function failedGoogleReason(meta: unknown): string | null {
  const info = googleErrorInfo(meta)
  if (info === null || info.domain !== GOOGLE_MCP_DOMAIN) return null
  return FAILED_GOOGLE_REASONS.get(info.reason) ?? null
}

/** Classifies an answer that arrived: a complete result or an input_required one. */
export function classifyResult(result: unknown): Outcome {
  if (!isObject(result)) return { kind: 'unknown', error: 'bad_response' }
  if (result.resultType === 'input_required') {
    const confirmation = parseConfirmation(result)
    return confirmation === null
      ? { kind: 'unknown', error: 'unexpected_input_request' }
      : { kind: 'needs_confirmation', confirmation }
  }
  if (!Array.isArray(result.content)) return { kind: 'unknown', error: 'bad_response' }
  const toolResult: ToolResult = { content: result.content }
  if (result.structuredContent !== undefined) toolResult.structuredContent = result.structuredContent
  if (result.isError === true) {
    toolResult.isError = true
    const failed = failedGoogleReason(result._meta)
    // Any other error result: the tool may have sent the mail and then failed.
    return failed === null ? { kind: 'unknown', error: 'error_result', result: toolResult } : { kind: 'failed', error: failed }
  }
  return { kind: 'succeeded', result: toolResult }
}

/**
 * The tool server's answer to the request that carried the call, as the SDK
 * received it: a result or an error, read from the envelope whose id is
 * exactly the one sent. `foreign`: a response with another id (or the same
 * value as another type, which the SDK would still take for ours), or a
 * second response. null: no response arrived.
 */
export type ServerAnswer = { kind: 'result'; result: unknown } | { kind: 'error'; code: unknown } | { kind: 'foreign' } | null

/**
 * The answer so far, after one more JSON-RPC message the SDK received. Kept
 * as messages arrive, so nothing but this needs to be remembered: the one
 * answer with our id, or that another response came. Messages that are not
 * responses (requests or notifications from the server) answer nothing and
 * change nothing.
 */
export function nextAnswer(previous: ServerAnswer, message: unknown, requestId: string | number | undefined): ServerAnswer {
  if (previous?.kind === 'foreign') return previous
  if (!isObject(message) || !('id' in message) || !('result' in message || 'error' in message)) return previous
  // Exactly our id, of the same type: the SDK looks an answer up by
  // Number(id), so "1" would settle the request sent as 1.
  if (requestId === undefined || typeof message.id !== typeof requestId || message.id !== requestId) return { kind: 'foreign' }
  // A second answer to our request: which one did the server mean?
  if (previous !== null) return { kind: 'foreign' }
  return 'error' in message
    ? { kind: 'error', code: isObject(message.error) ? message.error.code : undefined }
    : { kind: 'result', result: message.result }
}

/** The answer in a list of messages, in order (nextAnswer applied to each). */
export function answerTo(messages: readonly unknown[], requestId: string | number | undefined): ServerAnswer {
  let answer: ServerAnswer = null
  for (const message of messages) answer = nextAnswer(answer, message, requestId)
  return answer
}

function findInChain<T>(error: unknown, test: (item: unknown) => item is T): T | null {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth++) {
    if (test(current)) return current
    current = current instanceof Error ? current.cause : undefined
  }
  return null
}

/** Refused by the tool server or never sent: Google did not take this request. */
const refused = (attempt: Attempt) =>
  attempt.state === 'not_sent' || (attempt.state === 'answered' && (attempt.status === 401 || attempt.status === 403))

const CONNECTION_LOST_CODES = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE', 'UND_ERR_CLOSED', 'ETIMEDOUT'])

/**
 * Classifies an error thrown while sending the call. `attempts` are the
 * requests that carried the call (from the guarded fetch), `needsReauth`
 * whether Google refused the refresh, `answer` what the tool server answered
 * to the last of them (answerTo).
 */
export function classifyError(error: unknown, attempts: Attempt[], needsReauth: boolean, answer: ServerAnswer = null): Outcome {
  const last = attempts.at(-1)
  // No request that carries the call was even started.
  if (attempts.length === 0) {
    const notSent = findInChain(error, (item): item is NotSentError => item instanceof NotSentError)
    return { kind: 'failed', error: notSent?.reason ?? 'not_sent' }
  }
  const earlierRefused = attempts.slice(0, -1).every(refused)

  // An answer with another id, or two answers: we cannot say which request
  // the SDK settled with what, so nothing about it counts.
  if (answer?.kind === 'foreign') return { kind: 'unknown', error: 'foreign_response' }

  // A JSON-RPC error counts only if the server really sent it, as the answer
  // to this request: the code must be the error code in the envelope with
  // our id, not just in an error the SDK made.
  if (error instanceof ProtocolError && typeof error.code === 'number') {
    const code = error.code
    const serverSent = answer?.kind === 'error' && answer.code === code
    if (FAILED_RPC_CODES.has(code) && last?.state === 'answered' && earlierRefused && serverSent) {
      return { kind: 'failed', error: `rpc_${code}` }
    }
    return { kind: 'unknown', error: `rpc_${code}` }
  }

  // Nothing that carried the call was taken by the tool server: every
  // request was refused with 401 or 403, or never sent at all.
  if (attempts.every(refused)) {
    const notSent = findInChain(error, (item): item is NotSentError => item instanceof NotSentError)
    let reason: string
    if (needsReauth) reason = 'needs_reauth'
    else if (notSent !== null) reason = notSent.reason
    else if (last?.status === 403) reason = 'http_403'
    else if (last?.status === 401 && attempts.length >= 2) reason = 'http_401'
    else if (last?.status === 401) reason = 'refresh_failed'
    else reason = 'not_sent'
    return needsReauth ? { kind: 'failed', error: reason, needsReauth: true } : { kind: 'failed', error: reason }
  }

  // It may have run.
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) return { kind: 'unknown', error: 'timeout' }
  if (findInChain(error, (item): item is DeadlineError => item instanceof DeadlineError)) return { kind: 'unknown', error: 'timeout' }
  if (findInChain(error, (item): item is ResponseTooLargeError => item instanceof ResponseTooLargeError)) {
    return { kind: 'unknown', error: 'response_too_large' }
  }
  if (findInChain(error, (item): item is RedirectRefusedError => item instanceof RedirectRefusedError)) {
    return { kind: 'unknown', error: 'redirect' }
  }
  if (error instanceof SdkHttpError) {
    const status = (error.data as { status?: unknown } | undefined)?.status
    return { kind: 'unknown', error: typeof status === 'number' ? `http_${status}` : 'http_error' }
  }
  if (error instanceof SyntaxError) return { kind: 'unknown', error: 'bad_response' }
  const lost = findInChain(
    error,
    (item): item is Error => item instanceof Error && CONNECTION_LOST_CODES.has(String((item as { code?: unknown }).code)),
  )
  if (lost !== null) return { kind: 'unknown', error: 'connection_lost' }
  return { kind: 'unknown', error: 'unexpected' }
}
