// Step 6 of a request: the MCP SDK frames, negotiates and answers.
//
// One low-level `Server` is made per request, with handlers for tools/list
// and tools/call only; the SDK itself answers `initialize`, `server/discover`,
// `ping` and the notifications. We write no protocol code: the SDK checks the
// 2026-07-28 envelope, the MCP-Protocol-Version / Mcp-Method / Mcp-Name
// headers against the body, and builds every response.
//
// Two legs, both stateless and answering with one JSON body (no streams):
// - 2026-07-28 requests (they carry the protocol version in `_meta`) go to
//   `createMcpHandler` with `responseMode: 'json'`.
// - 2025-era requests (`initialize`, then plain requests) go to the SDK's
//   streamable HTTP transport, made per request with `sessionIdGenerator:
//   undefined` (stateless) and `enableJsonResponse: true`. createMcpHandler's
//   own stateless fallback would answer them as an SSE stream, so we route
//   with the SDK's `isLegacyRequest` instead, as its documentation shows.
//
// The SDK gets the body we parsed, never the bytes, and a copy of the request
// without the body and without the Authorization header: the agent key never
// reaches it.

import {
  type AuthInfo,
  type CallToolResult,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  type Tool,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  isLegacyRequest,
} from '@modelcontextprotocol/server'
import { errorName } from '../core/log.ts'
import type { Deps, Runner } from '../core/types.ts'
import type { Agent } from './auth.ts'
import { MAX_BODY_BYTES } from './body.ts'
import type { ToolCallParams } from './envelope.ts'
import { type Notify, callTool } from './call.ts'
import { listTools } from './tools.ts'

/** What the handlers of one request need to know. */
interface RequestContext {
  agent: Agent
  /** The tools/call of this request as our strict parse read it, or null for another method. */
  toolCall: ToolCallParams | null
  /** When the hold ends, in ms since the epoch on this server. */
  deadline: number
  /** Aborts when the client goes away. */
  signal: AbortSignal
}

const SERVER_INFO = { name: 'tool-permit', version: '2.0.0' }

export interface SdkHandler {
  /** Serves one request whose body passed our checks. `body` is the parsed body. */
  serve(request: Request, body: unknown, context: RequestContext): Promise<Response>
}

export function createSdkHandler(deps: Deps, runner: Runner, notify: Notify): SdkHandler {
  /** One server for one request. The agent comes from the key, through `context`. */
  function buildServer(context: RequestContext): Server {
    const { agent } = context
    const server = new Server(SERVER_INFO, { capabilities: { tools: {} } })

    server.setRequestHandler('tools/list', async () => {
      try {
        const tools = await listTools(deps, agent)
        deps.log.info('tools_listed', { agent: agent.name, profile: agent.profile, count: tools.length })
        return { tools: tools as Tool[] }
      } catch (error) {
        deps.log.error('tools_list_error', { agent: agent.name, profile: agent.profile, error: errorName(error) })
        throw new ProtocolError(ProtocolErrorCode.InternalError, 'The tool list is not available right now. Try again later.')
      }
    })

    server.setRequestHandler('tools/call', async (request, ctx) => {
      // The SDK aborts its own signal when the exchange closes; ours follows the HTTP request.
      const signal = AbortSignal.any([ctx.mcpReq.signal, context.signal])
      // The name and arguments come from our own parse, not from the SDK's
      // copy, which may have left out a key. One request is one message, so
      // the SDK's request is this one; if the names disagree, something is
      // wrong and nothing is done.
      const toolCall = context.toolCall
      if (toolCall === null || toolCall.name !== request.params.name) {
        deps.log.error('tool_call_mismatch', { agent: agent.name, profile: agent.profile })
        throw new ProtocolError(ProtocolErrorCode.InternalError, 'The request could not be processed. Nothing was stored and nothing ran.')
      }
      const result = await callTool({ deps, runner, notify, agent, deadline: context.deadline, signal }, toolCall.name, toolCall.arguments)
      // A ToolResult is a CallToolResult; its content blocks are the tool server's, passed on as stored.
      return result as CallToolResult
    })
    return server
  }

  // The context of a request travels to the factory in `authInfo`, which the
  // SDK passes through untouched. The map is keyed by that object, so nothing
  // is serialised into it: `token` is empty and is never the agent key.
  const contexts = new WeakMap<AuthInfo, RequestContext>()

  const modern = createMcpHandler(
    (factoryContext) => {
      const context = factoryContext.authInfo === undefined ? undefined : contexts.get(factoryContext.authInfo)
      // Fail closed: a server without an agent is never made.
      if (context === undefined) throw new Error('no request context')
      return buildServer(context)
    },
    {
      legacy: 'reject',
      responseMode: 'json',
      maxRequestBodySize: MAX_BODY_BYTES,
      onerror: (error) => deps.log.warn('mcp_sdk_rejected', { error: errorName(error) }),
    },
  )

  async function serveLegacy(request: Request, body: unknown, context: RequestContext): Promise<Response> {
    const server = buildServer(context)
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    transport.onerror = (error) => deps.log.warn('mcp_sdk_rejected', { error: errorName(error) })
    await server.connect(transport)
    // In JSON mode the transport's answer never settles if the client goes
    // away, so race it against the abort. Closing the transport aborts the
    // handler's own signal, which ends a hold.
    let onAbort: (() => void) | undefined
    const gone = new Promise<Response>((resolve) => {
      onAbort = () => {
        void transport.close().catch(() => {})
        resolve(new Response(null, { status: 499 }))
      }
      if (context.signal.aborted) onAbort()
      else context.signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([transport.handleRequest(request, { parsedBody: body }), gone])
    } finally {
      if (onAbort !== undefined) context.signal.removeEventListener('abort', onAbort)
      await transport.close().catch(() => {})
      await server.close().catch(() => {})
    }
  }

  return {
    async serve(original, body, context) {
      // A copy with no body, and without the headers the SDK must not see.
      const headers = new Headers(original.headers)
      headers.delete('authorization')
      headers.delete('content-length')
      const request = new Request(original.url, { method: 'POST', headers, signal: context.signal })

      if (await isLegacyRequest(request, body, { maxRequestBodySize: MAX_BODY_BYTES })) {
        return serveLegacy(request, body, context)
      }
      const authInfo: AuthInfo = { token: '', clientId: context.agent.id, scopes: [] }
      contexts.set(authInfo, context)
      return modern.fetch(request, { authInfo, parsedBody: body })
    },
  }
}
