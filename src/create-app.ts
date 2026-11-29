// Builds the Hono app. This is the only file that wires the three modules
// together: submit (agents), decide (the owner) and execute (the vault).
// See docs/design.md, "The three modules and their boundary".

import { Hono } from 'hono'
import type { Config } from './config.ts'
import { errorName, type Logger } from './core/log.ts'
import { type Notifier, createNotifier } from './core/notify.ts'
import type { Deps, Executor } from './core/types.ts'
import type { Pool } from './db.ts'
import { type Auth, createAuth } from './decide/auth.ts'
import { createDecideRoutes } from './decide/routes.ts'
import { createExecutor } from './execute/index.ts'
import { createSubmitRoutes } from './submit/routes.ts'

export interface AppOptions {
  config: Config
  pool: Pool
  log: Logger
  /** See Deps.background. The Vercel entry passes `waitUntil`. */
  background?: (work: Promise<unknown>) => void
  /** Tests may pass their own executor or login, to test one module alone. */
  executor?: Executor
  auth?: Auth
  /** Sends push messages. Tests pass one with a fake sender. */
  notifier?: Notifier
}

export function createApp(options: AppOptions): Hono {
  const { config, pool, log } = options
  const deps: Deps = { config: config.shared, pool, log, background: options.background }
  // The vault key and the Google client secret go to the executor and nowhere else.
  const executor = options.executor ?? createExecutor(deps, config.execute)
  const auth = options.auth ?? createAuth(deps)

  const app = new Hono()

  // An error that nothing handled. The answer says nothing about the cause.
  app.onError((error, c) => {
    log.error('unhandled_error', { path: c.req.path, error: errorName(error) })
    return c.json({ error: 'internal error' }, 500)
  })

  // Host names. Agents use one host name and the browser another, so that the
  // session cookie never travels with agent traffic. A request for a host
  // name that is neither is refused.
  const appHost = new URL(config.shared.appOrigin).host
  const mcpHost = new URL(config.shared.mcpOrigin).host
  app.use(async (c, next) => {
    // In development both can be the same; then only the path decides.
    if (appHost === mcpHost) return next()
    const host = c.req.header('host')
    const forAgents = c.req.path === '/mcp' || c.req.path.startsWith('/mcp/')
    if (host === mcpHost && forAgents) return next()
    if (host === appHost && !forAgents) return next()
    return c.json({ error: 'not found' }, 404)
  })

  // submit gets only `run`: agent-facing code cannot reach the connection methods.
  // One notifier for both: submit tells the owner's devices about a held
  // call, and the owner's API sends the test message.
  const notifier = options.notifier ?? createNotifier(deps)
  app.route('/mcp', createSubmitRoutes(deps, { run: (profile, callId) => executor.run(profile, callId) }, (profile, call) => notifier.notify(profile, call)))
  app.route('/api', createDecideRoutes(deps, executor, auth, { notifier }))

  app.notFound((c) => c.json({ error: 'not found' }, 404))
  return app
}
