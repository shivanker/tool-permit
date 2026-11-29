// The owner's API, mounted at /api by src/create-app.ts. See docs/design.md,
// "The owner's API: /api/*". The shapes are in ./api-types.ts.
//
// The order of registration is the order of the checks. Hono runs the
// handlers that match a request in the order they were added, and stops at
// the first one that answers without calling next(). So:
//
//   1. /health, /auth/* and /cron/daily answer here, before any session check.
//   2. Every other request needs a session, else 401. The profile comes from
//      the session and from nowhere else: no route reads one from the path,
//      the query or the body.
//   3. Every request other than GET needs the app's Origin and a JSON
//      Content-Type, else 403, and a body of at most 64 KiB, else 413.
//   4. The routes. An unknown path answers 404 (after the session check, so a
//      signed-out caller learns nothing about which routes exist).

import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { errorName } from '../core/log.ts'
import { type Notifier, createNotifier } from '../core/notify.ts'
import type { Deps, Executor } from '../core/types.ts'
import type { Auth } from './auth.ts'
import { agentRoutes } from './routes/agents.ts'
import { callRoutes } from './routes/calls.ts'
import { connectionRoutes } from './routes/connections.ts'
import { cronRoutes } from './routes/cron.ts'
import { ApiRefusal, MAX_BODY_BYTES, type OwnerEnv } from './routes/http.ts'
import { meRoutes } from './routes/me.ts'
import { pushRoutes } from './routes/push.ts'
import { ruleRoutes } from './routes/rules.ts'

export interface DecideOptions {
  /** Sends push messages. By default one is made from `deps`; tests pass one with a fake sender. */
  notifier?: Notifier
}

export function createDecideRoutes(deps: Deps, executor: Executor, auth: Auth, options: DecideOptions = {}): Hono {
  const { config, log } = deps
  const notifier = options.notifier ?? createNotifier(deps)
  const api = new Hono<OwnerEnv>()

  // A refusal that a route chose becomes its answer. Anything else is a
  // failure of the server: the answer says nothing about it, and the log
  // has the error's class only (a message can hold data).
  api.onError((error, c) => {
    if (error instanceof ApiRefusal) return c.json({ error: error.message, code: error.code }, error.status)
    log.error('api_error', { method: c.req.method, route: c.req.routePath, error: errorName(error) })
    return c.json({ error: 'internal error' }, 500)
  })

  // 1. No session needed.
  api.get('/health', (c) => c.json({ ok: true }))
  api.route('/auth', auth.routes)
  api.route('/', cronRoutes(deps))

  // 2. The session.
  api.use('*', async (c, next) => {
    const session = await auth.getSession(c.req.raw)
    if (session === null) return c.json({ error: 'signed out', code: 'signed_out' }, 401)
    c.set('session', session)
    await next()
  })

  // 3. A request that changes something must come from the app itself.
  // Hono's csrf middleware checks only form content types, and would let a
  // cross-site JSON request through; this checks both headers for every
  // method but GET. A browser cannot send a cross-site request with a JSON
  // Content-Type without a CORS preflight, which this server never allows,
  // and it always sends Origin on such a request.
  api.use('*', async (c, next) => {
    if (c.req.method === 'GET') return next()
    if (c.req.header('origin') !== config.appOrigin) return c.json({ error: 'wrong origin', code: 'bad_origin' }, 403)
    const contentType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') return c.json({ error: 'the body must be JSON', code: 'not_json' }, 403)
    return next()
  })
  api.use(
    '*',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: 'the body is too large', code: 'body_too_large' }, 413),
    }),
  )

  // 4. The routes.
  api.route('/', meRoutes(deps, auth))
  api.route('/', callRoutes(deps, executor))
  api.route('/', agentRoutes(deps))
  api.route('/', connectionRoutes(deps, executor))
  api.route('/', ruleRoutes(deps))
  api.route('/', pushRoutes(deps, notifier))

  api.notFound((c) => c.json({ error: 'not found', code: 'not_found' }, 404))
  return api as unknown as Hono
}
