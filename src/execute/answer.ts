// What the guard (fetch.ts) checks in an answer of the tool server's MCP
// endpoint before the MCP SDK may see it. The guard reads the whole body
// first; these functions decide on the complete text. Pure, so each rule has
// a unit test (answer.test.ts).
//
// Why: the SDK settles a request with the first answer that matches it and
// reads no further, it matches ids by Number(id), and it reads JSON with
// JSON.parse (the last of two equal keys wins). An answer that only looks
// like ours, or a stream that says one thing and then another, must not
// decide a call or become the tool list. So the SDK only ever gets an answer
// that is complete and says one thing: exactly one response, carrying
// exactly the id that was sent.
//
// This is the only MCP framing tool-permit reads itself, and it is kept
// small: the JSON-RPC envelope (is it a response, a notification, or
// something else; which id) and, for an event stream, the lines of the
// stream. The SDK still does the protocol.

import { strictParse } from '../core/strict-json.ts'

/** The one response the guard verified: its result, or its error's code. */
export type VerifiedAnswer = { kind: 'result'; result: unknown } | { kind: 'error'; code: unknown }

/**
 * Why an answer was refused. Each becomes the outcome's error code
 * (`unknown`) for a call; for a tool list the refresh fails.
 *
 * - `bad_response`: a JSON body that is not one JSON-RPC response (it does
 *   not parse strictly, repeats a key, is not an object).
 * - `bad_event`: an event stream with a line or an event payload that is not
 *   what we read (see checkEventStreamAnswer).
 * - `foreign_response`: a response with another id (another value, another
 *   type, or a number whose text is not exactly an integer), or a second
 *   response.
 * - `server_request`: a request from the server. The SDK would answer it or
 *   act on it; tool-permit never takes one.
 * - `no_answer`: no response at all.
 * - `stream_broken`: an event stream that did not end at an event boundary.
 *   (The guard also uses it for a stream whose body broke off.)
 */
export type AnswerProblem = 'bad_response' | 'bad_event' | 'foreign_response' | 'server_request' | 'no_answer' | 'stream_broken'

export type AnswerCheck = { ok: true; answer: VerifiedAnswer } | { ok: false; problem: AnswerProblem }

const refuse = (problem: AnswerProblem): AnswerCheck => ({ ok: false, problem })

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** What one JSON-RPC message (one JSON text) is. */
type Message =
  | { kind: 'response'; id: unknown; answer: VerifiedAnswer }
  | { kind: 'notification' }
  | { kind: 'refused'; problem: AnswerProblem }

/**
 * Reads one JSON-RPC message strictly: no key repeated at any depth, and a
 * numeric `id` must be written as an integer that a double holds exactly
 * (so `1.0000000000000001` and `1e0` are not 1). `unreadable` is the
 * problem to report for text that is not a message.
 */
function readMessage(text: string, unreadable: 'bad_response' | 'bad_event'): Message {
  // `error.code` is read the same way as `id`: a code such as
  // -32602.0000000000000001 would otherwise round to a code that means
  // "refused, nothing was done".
  const parsed = strictParse(text, { exactIntegerAt: [['id'], ['error', 'code']] })
  if (!parsed.ok) return { kind: 'refused', problem: parsed.error === 'inexact_integer' ? 'foreign_response' : unreadable }
  const message = parsed.value
  // One object: the SDK sends one request per POST, so a batch is not an answer to it.
  if (!isObject(message) || message.jsonrpc !== '2.0') return { kind: 'refused', problem: unreadable }
  const hasId = Object.hasOwn(message, 'id')
  if (Object.hasOwn(message, 'method')) {
    // A notification (a method, no id) answers nothing and changes nothing.
    // Its `params`, if any, must be an object: the SDK throws away a
    // notification of another shape and reads on, and what the SDK would
    // skip must not count as read here.
    const paramsOk = !Object.hasOwn(message, 'params') || isObject(message.params)
    if (!hasId && typeof message.method === 'string' && paramsOk) return { kind: 'notification' }
    return { kind: 'refused', problem: hasId ? 'server_request' : unreadable }
  }
  const hasResult = Object.hasOwn(message, 'result')
  const hasError = Object.hasOwn(message, 'error')
  // A response has an id and exactly one of result and error.
  if (!hasId || hasResult === hasError) return { kind: 'refused', problem: unreadable }
  // As the SDK reads them: a result is an object; an error is an object with
  // an integer code and a message.
  if (hasResult && !isObject(message.result)) return { kind: 'refused', problem: unreadable }
  if (hasError && !(isObject(message.error) && Number.isSafeInteger(message.error.code) && typeof message.error.message === 'string')) {
    return { kind: 'refused', problem: unreadable }
  }
  const answer: VerifiedAnswer = hasResult
    ? { kind: 'result', result: message.result }
    : { kind: 'error', code: (message.error as Record<string, unknown>).code }
  return { kind: 'response', id: message.id, answer }
}

/** Exactly the id that was sent, of the same type. (A numeric id's text was checked by readMessage.) */
const isOurId = (id: unknown, requestId: string | number) => typeof id === typeof requestId && id === requestId

/** A JSON body (`application/json`, or the body of an HTTP 400): exactly one response, with our id. */
export function checkJsonAnswer(text: string, requestId: string | number): AnswerCheck {
  const message = readMessage(text, 'bad_response')
  if (message.kind === 'refused') return refuse(message.problem)
  if (message.kind === 'notification') return refuse('no_answer')
  if (!isOurId(message.id, requestId)) return refuse('foreign_response')
  return { ok: true, answer: message.answer }
}

/**
 * An event stream (`text/event-stream`), complete. The grammar accepted is a
 * strict subset of Server-Sent Events, read as the SDK's parser
 * (eventsource-parser) reads it, so that what passes here means the same to
 * the SDK:
 *
 * - Lines end with LF or CRLF. A CR anywhere else is refused (SSE allows a
 *   lone CR; we do not need it). The text must end with a line ending.
 * - A line that begins with `:` is a comment, and is skipped.
 * - Any other line is a field, `name:value` or `name` alone (empty value);
 *   one space after the colon is dropped. The names are `data` (appended to
 *   the event's data; several `data` lines are joined with LF), `event` (the
 *   event's type), `id` (ignored: nothing reconnects), and `retry` (digits
 *   only; ignored). Any other name is refused.
 * - An empty line ends an event. An event of type `message` (or with no
 *   type, or an empty one) and non-empty data is a JSON-RPC message, read
 *   strictly. An event of another type is skipped, as the SDK skips it; so
 *   is an event with empty data.
 * - The stream must end at an event boundary: a field line after the last
 *   empty line is an unfinished event, which a parser drops without a word
 *   when the body ends, so the whole answer is refused (`stream_broken`).
 *
 * Among the messages there must be exactly one response, with our id.
 * Notifications may come before or after it. Anything else refuses the
 * answer: a second response, a response with another id, a request from the
 * server, or data that does not read.
 */
export function checkEventStreamAnswer(text: string, requestId: string | number): AnswerCheck {
  if (text !== '' && !text.endsWith('\n')) return refuse('stream_broken')
  const lines = text.split('\n')
  // The empty string after the last line ending.
  lines.pop()

  let answer: VerifiedAnswer | null = null
  // The event being read: its data lines, its type, and whether any field was seen since the last empty line.
  let data: string[] = []
  let type = ''
  let open = false

  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.includes('\r')) return refuse('bad_event')

    if (line === '') {
      // The end of an event.
      const payload = data.join('\n')
      if ((type === '' || type === 'message') && payload !== '') {
        const message = readMessage(payload, 'bad_event')
        if (message.kind === 'refused') return refuse(message.problem)
        if (message.kind === 'response') {
          if (answer !== null || !isOurId(message.id, requestId)) return refuse('foreign_response')
          answer = message.answer
        }
      }
      data = []
      type = ''
      open = false
      continue
    }
    if (line.startsWith(':')) continue

    const colon = line.indexOf(':')
    const name = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    open = true
    if (name === 'data') data.push(value)
    else if (name === 'event') type = value
    else if (name === 'retry') {
      if (!/^[0-9]+$/.test(value)) return refuse('bad_event')
    } else if (name !== 'id') return refuse('bad_event')
  }

  if (open) return refuse('stream_broken')
  if (answer === null) return refuse('no_answer')
  return { ok: true, answer }
}
