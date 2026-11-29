// The execute module: the only code that reads the vault key, the Google
// client secret and the `secrets` table. The other modules reach it through
// the Executor interface (src/core/types.ts). See docs/design.md, "The three
// modules and their boundary".
//
//   vault.ts     the secrets table
//   google.ts    where Google's sign-in hosts are
//   fetch.ts     the only fetch: where tokens may go, no redirects, the dispatch fence
//   oauth.ts     the sign-in (startConnect, finishConnect) and the token store for the SDK
//   tools.ts     refreshTools: the tool list and its hashes
//   upstream.ts  callTool: one call to the tool server
//   outcome.ts   failed, unknown, succeeded or needs_confirmation

import type { ExecuteConfig } from '../config.ts'
import { errorName } from '../core/log.ts'
import type { Deps, Executor } from '../core/types.ts'
import type { ExecuteContext } from './context.ts'
import { googleEndpoints } from './google.ts'
import { finishConnect, startConnect } from './oauth.ts'
import { refreshTools } from './tools.ts'
import { type CallToolRequest, callTool } from './upstream.ts'
import { deleteTokens } from './vault.ts'

export type { CallToolRequest } from './upstream.ts'

/** The executor, plus callTool for the run and for tests. Other modules see only Executor. */
export interface ExecutorWithCalls extends Executor {
  callTool(request: CallToolRequest): ReturnType<typeof callTool>
}

export function createExecutor(deps: Deps, config: ExecuteConfig): ExecutorWithCalls {
  const ctx: ExecuteContext = {
    pool: deps.pool,
    log: deps.log,
    shared: deps.config,
    config,
    endpoints: googleEndpoints(deps.config.testGoogleBaseUrl),
  }
  return {
    // STUB, to be joined with src/core/calls.ts (written in another piece of work):
    //
    //   const claim = await claimCall(pool, profile, callId)     // approved -> running; returns the
    //   if (!claim) return                                      //   call, its arguments, the
    //   await refreshTools(ctx, profile, claim.connectionId)    //   generation and the run token
    //   ... the rechecks of the claim, against the fresh hashes ...
    //   const outcome = await callTool(ctx, {
    //     profile, connectionId: claim.connectionId, generation: claim.generation,
    //     tool: claim.tool, arguments: claim.arguments, confirmation: claim.confirmation,
    //     beforeSend: () => markDispatched(pool, profile, callId, claim.runToken),
    //   })
    //   await finishCall(pool, profile, callId, claim.runToken, outcome)
    //
    // Until then it runs nothing, so an approved call stays `approved`.
    run: async (profile, callId) => {
      deps.log.warn('execute.run_not_joined', { profile, call: callId })
    },
    startConnect: (profile, connectionId, sessionId) => startConnect(ctx, profile, connectionId, sessionId),
    finishConnect: async (profile, sessionId, query) => {
      const result = await finishConnect(ctx, profile, sessionId, query)
      // The sign-in stands even if the tool list cannot be fetched now: the
      // claim of each call fetches it again.
      await refreshTools(ctx, profile, result.connectionId).catch((error: unknown) => {
        deps.log.warn('execute.tools_not_refreshed', { profile, connection: result.connectionId, error: errorName(error) })
      })
      return result
    },
    refreshTools: async (profile, connectionId) => {
      await refreshTools(ctx, profile, connectionId)
    },
    forget: async (profile, connectionId) => {
      await deleteTokens(deps.pool, profile, connectionId)
      deps.log.info('execute.tokens_deleted', { profile, connection: connectionId })
    },
    callTool: (request) => callTool(ctx, request),
  }
}
