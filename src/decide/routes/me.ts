// GET /api/me: who is signed in, and what the app needs to know about the deployment.

import { Hono } from 'hono'
import type { Deps } from '../../core/types.ts'
import type { Me } from '../api-types.ts'
import { type Auth, FRESH_SESSION_SECONDS, MAX_PASSKEYS } from '../auth.ts'
import { type OwnerEnv, sessionOf } from './http.ts'

export function meRoutes(deps: Deps, auth: Auth): Hono<OwnerEnv> {
  const routes = new Hono<OwnerEnv>()

  routes.get('/me', async (c) => {
    const session = sessionOf(c)
    const profile = await deps.pool.query<{ display_name: string }>('SELECT display_name FROM profiles WHERE name = $1', [session.profile])
    // Whether this session may add a passkey, by the same test and the same
    // clock as the login's check (src/decide/auth.ts, checkSignedInAdd). That
    // check is the one that counts; this only tells the app whether to offer it.
    const fresh = await deps.pool.query<{ fresh: boolean }>(
      `SELECT "createdAt" > clock_timestamp() - make_interval(secs => $3) AS fresh
         FROM session WHERE id = $1 AND "userId" = $2`,
      [session.sessionId, session.userId, FRESH_SESSION_SECONDS],
    )
    const answer: Me = {
      profile: session.profile,
      displayName: profile.rows[0]?.display_name ?? session.profile,
      passkeys: await auth.passkeyCount(session.profile),
      vapidPublicKey: deps.config.vapid?.publicKey ?? null,
      mcpOrigin: deps.config.mcpOrigin,
      passkeyLimit: MAX_PASSKEYS,
      sessionFresh: fresh.rows[0]?.fresh === true,
    }
    return c.json(answer)
  })

  return routes
}
