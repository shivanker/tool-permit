// The execute module: the only code that reads the vault key, the Google
// client secret and the `secrets` table. The other modules reach it through
// the Executor interface (src/core/types.ts). See docs/design.md, "The three
// modules and their boundary".
//
//   vault.ts     the secrets table
//   google.ts    the exact URLs of Google's OAuth endpoints
//   fetch.ts     the only fetch: where tokens may go, no redirects, the dispatch fence
//   http.ts      sends each request once, with node:http / node:https
//   oauth.ts     the sign-in (startConnect, finishConnect) and the token store for the SDK
//   key.ts       setKey: the stored key of an API connection
//   tools.ts     refreshTools: the tool list and its hashes
//   upstream.ts  callTool: one call to the tool server
//   api.ts       callApi: one request of an API connection, with its stored key
//   sign.ts      AWS's signature
//   run.ts       a call's run: claim, check the tool, callTool or callApi, finish
//   outcome.ts   failed, unknown, succeeded or needs_confirmation

import type { ExecuteConfig } from '../config.ts'
import { errorName } from '../core/log.ts'
import type { Deps, Executor } from '../core/types.ts'
import type { ExecuteContext } from './context.ts'
import { googleEndpoints } from './google.ts'
import { setKey } from './key.ts'
import { finishConnect, startConnect } from './oauth.ts'
import { runCall } from './run.ts'
import { refreshTools } from './tools.ts'
import { forgetTokens } from './vault.ts'

export type { CallToolRequest } from './upstream.ts'

/**
 * The context the execute module runs in. Exported for the tests, which call
 * callTool (src/execute/upstream.ts) with it directly; the server only uses
 * createExecutor.
 */
export function createExecuteContext(deps: Deps, config: ExecuteConfig): ExecuteContext {
  return {
    pool: deps.pool,
    log: deps.log,
    shared: deps.config,
    config,
    endpoints: googleEndpoints(deps.config.testGoogleBaseUrl),
  }
}

/**
 * The executor that the other modules get: exactly the methods of Executor.
 * callTool, which sends caller-supplied arguments behind a caller-supplied
 * dispatch fence, is not on it; only the run reaches it, after the claim.
 */
export function createExecutor(deps: Deps, config: ExecuteConfig): Executor {
  const ctx = createExecuteContext(deps, config)
  return {
    // Never throws for a failure of the tool server: the outcome is stored on the call.
    run: (profile, callId) => runCall(ctx, deps, profile, callId),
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
    setKey: (profile, connectionId, key, account) => setKey(ctx, profile, connectionId, key, account),
    refreshTools: async (profile, connectionId) => {
      await refreshTools(ctx, profile, connectionId)
    },
    forget: async (profile, connectionId) => {
      await forgetTokens(deps.pool, profile, connectionId)
      deps.log.info('execute.tokens_deleted', { profile, connection: connectionId })
    },
  }
}
