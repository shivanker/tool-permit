// The daily job, for Vercel's cron: GET /api/cron/daily with
// `Authorization: Bearer <CRON_SECRET>`. It needs the secret and no session;
// a session does not stand in for the secret. Without a configured secret
// the route does not exist.

import { createHash, timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { prune } from '../../core/prune.ts'
import type { Deps } from '../../core/types.ts'
import type { DailyJobAnswer } from '../api-types.ts'
import { pruneLogin } from '../auth.ts'

/** True if the header is exactly `Bearer <secret>`. Compares in constant time. */
export function cronAuthorized(header: string | undefined, secret: string): boolean {
  if (header === undefined) return false
  // Hashing both first gives two buffers of one length, which
  // timingSafeEqual needs, and hides the secret's length.
  const given = createHash('sha256').update(header, 'utf8').digest()
  const expected = createHash('sha256').update(`Bearer ${secret}`, 'utf8').digest()
  return timingSafeEqual(given, expected)
}

/** `{ a: 1 }` as `{ login_a: 1 }`, for one flat log line. */
function prefixed(prefix: string, counts: object): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).map(([key, value]) => [`${prefix}_${key}`, value as number]))
}

export function cronRoutes(deps: Deps): Hono {
  const routes = new Hono()
  routes.get('/cron/daily', async (c) => {
    const secret = deps.config.cronSecret
    if (secret === null) return c.json({ error: 'not found', code: 'not_found' }, 404)
    if (!cronAuthorized(c.req.header('authorization'), secret)) return c.json({ error: 'unauthorized', code: 'unauthorized' }, 401)
    const counts = await prune(deps)
    // The login's own left-overs: expired challenges, sessions and setup tickets.
    const login = await pruneLogin(deps)
    deps.log.info('daily_job_done', { ...counts, ...prefixed('login', login) })
    const answer: DailyJobAnswer = { ...counts, login }
    return c.json(answer)
  })
  return routes
}
