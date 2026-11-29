// The agents' MCP endpoint, mounted at /mcp: POST /mcp/<profile>.
//
// A request passes these steps in order, and a failure ends it (the host
// check runs before, in create-app.ts). See docs/design.md, "The MCP endpoint".
//   1. Method and headers: only POST; no Cookie and no Origin header.
//   2. Key: the agent, from the key alone, before the body is read.
//   3. Budget: one request from the agent's budget.
//   4. Body: at most 256 KiB within 5 s, UTF-8, strict JSON, one object.
//   5. Method list and strict envelope.
//   6. The SDK, with the parsed body (server.ts).
// Anything that throws before the SDK is a refusal (503), never a pass.

import { Hono } from 'hono'
import type { Call } from '../core/calls.ts'
import { takeRequest } from '../core/limits.ts'
import { errorName } from '../core/log.ts'
import type { Deps, Runner } from '../core/types.ts'
import { findAgent } from './auth.ts'
import { BODY_READ_MS, readBody } from './body.ts'
import { checkEnvelope } from './envelope.ts'
import { createSdkHandler } from './server.ts'

/** A JSON-RPC error answer, addressed to `id` if it is known. */
function rpcError(status: number, code: number, message: string, id: string | number | null = null, headers: Record<string, string> = {}): Response {
  return Response.json({ jsonrpc: '2.0', error: { code, message }, id }, { status, headers })
}

/** One answer for every failure of the key, so that none of them can be told apart. */
function unauthorized(): Response {
  return rpcError(401, -32001, 'Unauthorized', null, { 'WWW-Authenticate': 'Bearer realm="tool-permit"' })
}

/**
 * The routes. `notify` tells the owner's devices about a held call; the
 * sender of pushes is built elsewhere, so it defaults to doing nothing.
 */
export function createSubmitRoutes(
  deps: Deps,
  runner: Runner,
  notify: (profile: string, call: Call) => Promise<void> = async () => {},
): Hono {
  const mcp = new Hono()
  const sdk = createSdkHandler(deps, runner, notify)
  const { log } = deps

  mcp.post('/:profile', async (c) => {
    // The hold is measured from here: the request has arrived.
    const receivedAt = Date.now()
    const raw = c.req.raw

    // 1. No browser may drive this endpoint: a cookie or an Origin means one is.
    if (raw.headers.has('cookie') || raw.headers.has('origin')) {
      log.info('mcp_refused', { reason: 'browser_headers', status: 403 })
      return rpcError(403, -32000, 'Forbidden')
    }

    let agent
    try {
      // 2. The key. Every failure is the same 401, and the body is not read.
      agent = await findAgent(deps, c.req.param('profile'), c.req.header('authorization'))
      if (agent === null) {
        log.info('mcp_refused', { reason: 'unauthorized', status: 401 })
        return unauthorized()
      }
      // 3. The budget.
      if (!(await takeRequest(deps.pool, agent.profile, agent.id))) {
        log.info('mcp_refused', { agent: agent.name, profile: agent.profile, reason: 'budget', status: 429 })
        return rpcError(429, -32000, 'Too many requests. Wait a little and try again.')
      }
    } catch (error) {
      log.error('mcp_unavailable', { step: 'key', error: errorName(error) })
      return rpcError(503, -32603, 'Service unavailable. Try again later.')
    }
    const fields = { agent: agent.name, profile: agent.profile }

    // 4. The body.
    let body
    try {
      body = await readBody(raw)
    } catch (error) {
      // The client stopped sending, or the stream broke.
      log.info('mcp_refused', { ...fields, reason: 'unreadable_body', status: 400, error: errorName(error) })
      return rpcError(400, -32700, 'Parse error: the body could not be read')
    }
    if (!body.ok) {
      const status = body.error === 'too_large' ? 413 : body.error === 'not_json_content_type' ? 415 : body.error === 'too_slow' ? 408 : 400
      log.info('mcp_refused', { ...fields, reason: body.error, status })
      if (body.error === 'too_large') return rpcError(413, -32600, 'Request too large: at most 256 KiB')
      if (body.error === 'too_slow') return rpcError(408, -32600, `Request timeout: the body did not arrive within ${BODY_READ_MS / 1000} seconds`)
      if (body.error === 'not_json_content_type') return rpcError(415, -32600, 'Content-Type must be application/json')
      if (body.error === 'inexact_integer') return rpcError(400, -32600, 'Invalid Request: a numeric id must be an integer of at most 2^53 - 1, written without a fraction or an exponent')
      return rpcError(400, -32700, `Parse error: ${body.error.replace('_', ' ')}`)
    }

    // 5. The method list and the strict envelope.
    const envelope = checkEnvelope(body.value)
    if (!envelope.ok) {
      log.info('mcp_refused', { ...fields, reason: 'envelope', code: envelope.code, status: 400 })
      return rpcError(400, envelope.code, envelope.message, envelope.id)
    }
    log.info('mcp_request', { ...fields, method: envelope.method, bytes: body.bytes })

    // 6. The SDK. It answers every error itself and does not throw.
    return sdk.serve(raw, body.value, {
      agent,
      toolCall: envelope.toolCall,
      deadline: receivedAt + deps.config.holdSeconds * 1000,
      signal: raw.signal,
    })
  })

  // The path exists, but only for POST.
  mcp.all('/:profile', () => {
    // A fixed label: the method is the caller's own text, sent before any key was checked.
    log.info('mcp_refused', { reason: 'method_not_allowed', status: 405 })
    return rpcError(405, -32000, 'Method not allowed', null, { Allow: 'POST' })
  })
  mcp.all('*', () => rpcError(404, -32000, 'Not found'))
  return mcp
}
