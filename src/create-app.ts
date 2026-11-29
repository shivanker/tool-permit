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
import { securityHeaders } from './headers.ts'
import { DEFAULT_PUBLIC_DIR, loadStaticFiles, serveStatic } from './static.ts'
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
  /** The built web app. Defaults to public/ next to src/; tests pass their own. */
  publicDir?: string
}

export function createApp(options: AppOptions): Hono {
  const { config, pool, log } = options
  const deps: Deps = { config: config.shared, pool, log, background: options.background }
  // The vault key and the Google client secret go to the executor and nowhere else.
  const executor = options.executor ?? createExecutor(deps, config.execute)
  const auth = options.auth ?? createAuth(deps)

  const app = new Hono()

  // First, so that it sets the security headers on every answer, including
  // the refusals below, 404s and errors.
  app.use(securityHeaders({ appOrigin: config.shared.appOrigin, mcpOrigin: config.shared.mcpOrigin }))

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
    // Vercel's cron calls the production deployment by its own address
    // (tool-permit-<id>-<team>.vercel.app), not by a domain, and that address
    // changes with each deployment. Vercel names it in x-vercel-deployment-url.
    // Only the cron path is let through there; it checks its own bearer secret
    // (CRON_SECRET), so a forged header reaches nothing else.
    if (c.req.path === '/api/cron/daily' && c.req.method === 'GET') {
      const deployment = c.req.header('x-vercel-deployment-url')
      const allowed = host !== undefined && host === deployment
      log.info('cron_request', { host: host ?? null, allowed })
      if (allowed) return next()
    }
    return c.json({ error: 'not found' }, 404)
  })

  // The web app, on the app host name only (the check above already keeps
  // the agents' host name to /mcp/*; the second check says so here too).
  const staticFiles = serveStatic(loadStaticFiles(options.publicDir ?? DEFAULT_PUBLIC_DIR, log))
  app.use(async (c, next) => {
    if (appHost !== mcpHost && c.req.header('host') !== appHost) return next()
    return staticFiles(c, next)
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
