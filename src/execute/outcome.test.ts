// The classification rules, one by one, with errors shaped like the ones the
// SDK and Node's fetch throw. test/execute/calls.test.ts runs the same rules
// against the fake Google; this file covers the rows the fake cannot produce
// (DNS, TLS, the other JSON-RPC codes) and the edges.

import { ProtocolError, SdkError, SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client'
import { describe, expect, test } from 'vitest'
import type { VerifiedAnswer } from './answer.ts'
import { AnswerRefusedError, type Attempt, NotSentError, RedirectRefusedError } from './fetch.ts'
import { classifyError, classifyResult, parseConfirmation } from './outcome.ts'

/** A request that was answered with this status, and the response the guard verified in it, if any. */
const answered = (status: number, answer: VerifiedAnswer | null = null): Attempt => ({ state: 'answered', status, requestId: 1, answer })
const broken: Attempt = { state: 'error', status: null, requestId: 1, answer: null }
const notSent: Attempt = { state: 'not_sent', status: null, requestId: 1, answer: null }
const inFlight: Attempt = { state: 'in_flight', status: null, requestId: 1, answer: null }
/** The server's error answer to our request, with this code, as the guard verified it. */
const serverError = (code: number): VerifiedAnswer => ({ kind: 'error', code })

const fetchFailed = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) })

const googleForm = () => ({
  resultType: 'input_required',
  inputRequests: {
    approval_choice: {
      method: 'elicitation/create',
      params: {
        mode: 'form',
        message: '**To:** dana@example.com',
        requestedSchema: {
          type: 'object',
          required: ['approval_choice'],
          properties: {
            approval_choice: {
              type: 'string',
              title: 'Allow tool-permit to use send_message for these recipients?',
              enum: ['ALLOW_ONCE', 'ALLOW_AUDIENCE_ALWAYS', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'],
              enumNames: ['Allow once', 'Always allow for these recipients', 'Always allow this tool', "Don't allow"],
            },
          },
        },
      },
    },
  },
  requestState: '{"elicitationId":"e","requestBinding":"b"}',
})

describe('classifyResult', () => {
  test('a complete result without isError is succeeded', () => {
    expect(classifyResult({ content: [{ type: 'text', text: 'ok' }] })).toEqual({
      kind: 'succeeded',
      result: { content: [{ type: 'text', text: 'ok' }] },
    })
  })

  test('Google\'s form is needs_confirmation, with its message, question, label and requestState', () => {
    expect(classifyResult(googleForm())).toEqual({
      kind: 'needs_confirmation',
      confirmation: {
        key: 'approval_choice',
        message: '**To:** dana@example.com',
        question: 'Allow tool-permit to use send_message for these recipients?',
        allowLabel: 'Allow once',
        requestState: '{"elicitationId":"e","requestBinding":"b"}',
      },
    })
  })

  test.each([
    ['no inputRequests', (form: any) => delete form.inputRequests],
    ['another method', (form: any) => (form.inputRequests.approval_choice.method = 'sampling/createMessage')],
    ['url mode', (form: any) => (form.inputRequests.approval_choice.params.mode = 'url')],
    ['no mode', (form: any) => delete form.inputRequests.approval_choice.params.mode],
    ['no message', (form: any) => delete form.inputRequests.approval_choice.params.message],
    ['a second property', (form: any) => (form.inputRequests.approval_choice.params.requestedSchema.properties.extra = { type: 'string' })],
    ['not required', (form: any) => (form.inputRequests.approval_choice.params.requestedSchema.required = [])],
    ['a number property', (form: any) => (form.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.type = 'number')],
    ['no ALLOW_ONCE', (form: any) => (form.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.enum = ['ALLOW_TOOL_ALWAYS'])],
    ['a non-string requestState', (form: any) => (form.requestState = 7)],
    ['no requestState', (form: any) => delete form.requestState],
    ['an empty requestState', (form: any) => (form.requestState = '')],
    ['a second required field', (form: any) => form.inputRequests.approval_choice.params.requestedSchema.required.push('reason')],
    ['the required field twice', (form: any) => form.inputRequests.approval_choice.params.requestedSchema.required.push('approval_choice')],
    ['a second input request', (form: any) => (form.inputRequests.other = form.inputRequests.approval_choice)],
  ])('a form with %s is unknown', (_name, spoil) => {
    const form = googleForm()
    spoil(form)
    expect(classifyResult(form)).toEqual({ kind: 'unknown', error: 'unexpected_input_request' })
  })

  test('a form under another key is unknown', () => {
    const form = googleForm() as any
    form.inputRequests = { choice: form.inputRequests.approval_choice }
    expect(parseConfirmation(form)).toBeNull()
  })

  const withReasons = (...reasons: string[]) => withDomain('mcp.googleapis.com', ...reasons)
  const withDomain = (domain: string, ...reasons: string[]) => ({
    isError: true,
    content: [{ type: 'text', text: 'x' }],
    _meta: {
      'google.com/error': { details: reasons.map((reason) => ({ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain })) },
    },
  })

  test('an error result is failed only with exactly one of Google\'s two reasons; otherwise unknown', () => {
    expect(classifyResult(withReasons('UserDeniedAction'))).toEqual({ kind: 'failed', error: 'user_denied' })
    expect(classifyResult(withReasons('AdminPolicyBlock'))).toEqual({ kind: 'failed', error: 'admin_policy_block' })
    expect(classifyResult(withReasons('QuotaExceeded')).kind).toBe('unknown')
    expect(classifyResult(withReasons('UserDeniedAction', 'Other')).kind).toBe('unknown')
    expect(classifyResult({ isError: true, content: [] }).kind).toBe('unknown')
  })

  test.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'])(
    'a reason that is the name of an inherited property (%s) is unknown',
    (reason) => {
      expect(classifyResult(withReasons(reason))).toMatchObject({ kind: 'unknown', error: 'error_result' })
    },
  )

  test('Google\'s reason under another domain, or with no domain, is unknown', () => {
    expect(classifyResult(withDomain('googleapis.com', 'UserDeniedAction')).kind).toBe('unknown')
    expect(classifyResult(withDomain('attacker.example', 'AdminPolicyBlock')).kind).toBe('unknown')
    const noDomain = withReasons('UserDeniedAction') as any
    delete noDomain._meta['google.com/error'].details[0].domain
    expect(classifyResult(noDomain).kind).toBe('unknown')
  })

  test('something that is not a result is unknown', () => {
    expect(classifyResult(null)).toEqual({ kind: 'unknown', error: 'bad_response' })
    expect(classifyResult({ content: 'no' })).toEqual({ kind: 'unknown', error: 'bad_response' })
  })
})

describe('classifyError', () => {
  test('nothing started: failed, with the reason the guard gave', async () => {
    expect(await classifyError(new NotSentError('not_dispatched'), [], false)).toEqual({ kind: 'failed', error: 'not_dispatched' })
    expect(await classifyError(new Error('boom'), [], false)).toEqual({ kind: 'failed', error: 'not_sent' })
  })

  test.each(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID'])(
    'a connection never made (%s) is failed',
    async (code) => {
      const error = new NotSentError('connect_failed', { cause: fetchFailed(code) })
      expect(await classifyError(error, [notSent], false)).toEqual({ kind: 'failed', error: 'connect_failed' })
    },
  )

  test.each([-32601, -32602, -32020, -32021, -32022])('a JSON-RPC error %i that the server sent is failed', async (code) => {
    expect(await classifyError(new ProtocolError(code, 'refused'), [answered(200, serverError(code))], false)).toEqual({
      kind: 'failed',
      error: `rpc_${code}`,
    })
  })

  test('a JSON-RPC error that the server did not send (the SDK made it) is unknown', async () => {
    expect((await classifyError(new ProtocolError(-32602, 'local'), [answered(200)], false)).kind).toBe('unknown')
    expect((await classifyError(new ProtocolError(-32602, 'local'), [answered(200, serverError(-32603))], false)).kind).toBe('unknown')
    expect((await classifyError(new ProtocolError(-32602, 'local'), [answered(200, { kind: 'result', result: {} })], false)).kind).toBe(
      'unknown',
    )
    // The verified error of an earlier request (a 401 carries none) is not this one's.
    expect((await classifyError(new ProtocolError(-32602, 'x'), [answered(401, serverError(-32602)), answered(200)], false)).kind).toBe(
      'unknown',
    )
  })

  test('an answer the guard refused is unknown, with the guard\'s reason', async () => {
    for (const problem of ['foreign_response', 'stream_broken', 'bad_event', 'bad_response', 'no_answer', 'server_request'] as const) {
      expect(await classifyError(new AnswerRefusedError(problem), [answered(200)], false)).toEqual({ kind: 'unknown', error: problem })
    }
    // Also when it reaches us inside another error.
    const wrapped = new Error('send failed', { cause: new AnswerRefusedError('stream_broken') })
    expect(await classifyError(wrapped, [answered(200)], false)).toEqual({ kind: 'unknown', error: 'stream_broken' })
  })

  test('another JSON-RPC error is unknown', async () => {
    expect(await classifyError(new ProtocolError(-32603, 'internal'), [answered(200, serverError(-32603))], false)).toEqual({
      kind: 'unknown',
      error: 'rpc_-32603',
    })
  })

  test('401 twice and 403 are failed; 401 then a failed refresh is failed', async () => {
    const http = (status: number) => new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, 'x', { status, statusText: '' })
    expect(await classifyError(http(401), [answered(401), answered(401)], false)).toEqual({ kind: 'failed', error: 'http_401' })
    expect(await classifyError(http(403), [answered(403)], false)).toEqual({ kind: 'failed', error: 'http_403' })
    expect(await classifyError(new Error('refresh failed'), [answered(401)], false)).toEqual({ kind: 'failed', error: 'refresh_failed' })
    expect(await classifyError(new Error('refresh refused'), [answered(401)], true)).toEqual({
      kind: 'failed',
      error: 'needs_reauth',
      needsReauth: true,
    })
  })

  test('a request still in flight, or one that broke, is never failed', async () => {
    expect((await classifyError(new Error('x'), [answered(401), inFlight], false)).kind).toBe('unknown')
    expect(await classifyError(fetchFailed('UND_ERR_SOCKET'), [broken], false)).toEqual({ kind: 'unknown', error: 'connection_lost' })
    expect(await classifyError(fetchFailed('ECONNRESET'), [answered(401), broken], false)).toEqual({ kind: 'unknown', error: 'connection_lost' })
  })

  test('a timeout, a redirect, another status, a body we cannot read, or anything else is unknown', async () => {
    const timeout = new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out')
    expect(await classifyError(timeout, [inFlight], false)).toEqual({ kind: 'unknown', error: 'timeout' })
    expect(await classifyError(new RedirectRefusedError(307), [answered(307)], false)).toEqual({ kind: 'unknown', error: 'redirect' })
    const http502 = new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'x', { status: 502, statusText: '' })
    expect(await classifyError(http502, [answered(502)], false)).toEqual({ kind: 'unknown', error: 'http_502' })
    expect(await classifyError(new SyntaxError('bad'), [answered(200)], false)).toEqual({ kind: 'unknown', error: 'bad_response' })
    expect(await classifyError(new Error('?'), [answered(200)], false)).toEqual({ kind: 'unknown', error: 'unexpected' })
  })
})
