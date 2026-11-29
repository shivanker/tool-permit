// The owner's devices for push messages. A device's subscription (endpoint
// and keys) comes from the browser's PushManager. The endpoint is a secret
// of the device: it is never logged and never shown back.

import { Hono } from 'hono'
import * as z from 'zod'
import type { Notifier } from '../../core/notify.ts'
import type { Deps } from '../../core/types.ts'
import { tx } from '../../db.ts'
import type { PushTestAnswer } from '../api-types.ts'
import { OK, type OwnerEnv, isUniqueViolation, readBody, refuse, sessionOf } from './http.ts'

/** A profile has at most this many devices. */
export const MAX_SUBSCRIPTIONS = 10

const endpoint = z
  .string()
  .max(2048)
  .refine((value) => {
    // Only https, and no user name or password in the URL. The server sends
    // requests here, so a plain http address is refused.
    try {
      const url = new URL(value)
      return url.protocol === 'https:' && url.username === '' && url.password === ''
    } catch {
      return false
    }
  }, 'must be an https URL')

// The keys are base64url text (a P-256 public key and a 16-byte secret).
const key = z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+=*$/, 'must be base64url')

const subscribeBody = z.strictObject({
  endpoint,
  keys: z.strictObject({ p256dh: key, auth: key }),
  // PushSubscription.toJSON() includes it, usually null. Not stored.
  expirationTime: z.number().nullable().optional(),
})
const unsubscribeBody = z.strictObject({ endpoint: z.string().max(2048) })
const emptyBody = z.strictObject({})

export function pushRoutes(deps: Deps, notifier: Notifier): Hono<OwnerEnv> {
  const routes = new Hono<OwnerEnv>()

  routes.post('/push/subscriptions', async (c) => {
    const { profile } = sessionOf(c)
    const body = await readBody(c, subscribeBody)
    try {
      await tx(deps.pool, async (client) => {
        // The profile's row, locked, so two subscriptions of one profile take
        // turns and the count below holds. Not a policy change: no bump.
        await client.query('SELECT 1 FROM profiles WHERE name = $1 FOR NO KEY UPDATE', [profile])
        const existing = await client.query<{ profile: string }>('SELECT profile FROM push_subscriptions WHERE endpoint = $1 FOR UPDATE', [
          body.endpoint,
        ])
        const owner = existing.rows[0]?.profile
        // Another profile's device: refuse, so one profile cannot take over
        // (and so silence) another's notifications.
        if (owner !== undefined && owner !== profile) throw refuse(409, 'endpoint_taken', 'this device is subscribed by another profile')
        if (owner === profile) {
          await client.query('UPDATE push_subscriptions SET p256dh = $3, auth = $4 WHERE endpoint = $1 AND profile = $2', [
            body.endpoint,
            profile,
            body.keys.p256dh,
            body.keys.auth,
          ])
          return
        }
        const count = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM push_subscriptions WHERE profile = $1', [profile])
        if ((count.rows[0] as { n: number }).n >= MAX_SUBSCRIPTIONS) {
          throw refuse(409, 'too_many_subscriptions', `a profile can have at most ${MAX_SUBSCRIPTIONS} devices`)
        }
        await client.query('INSERT INTO push_subscriptions (profile, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)', [
          profile,
          body.endpoint,
          body.keys.p256dh,
          body.keys.auth,
        ])
      })
    } catch (error) {
      // Two profiles inserting the same new endpoint at once: one wins.
      if (isUniqueViolation(error)) throw refuse(409, 'endpoint_taken', 'this device is subscribed by another profile')
      throw error
    }
    deps.log.info('push_subscribed', { profile })
    return c.json(OK)
  })

  routes.delete('/push/subscriptions', async (c) => {
    const { profile } = sessionOf(c)
    const body = await readBody(c, unsubscribeBody)
    // Only this profile's row. An endpoint that is not this profile's changes nothing.
    const result = await deps.pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND profile = $2', [body.endpoint, profile])
    deps.log.info('push_unsubscribed', { profile, count: result.rowCount ?? 0 })
    return c.json(OK)
  })

  routes.post('/push/test', async (c) => {
    const { profile } = sessionOf(c)
    await readBody(c, emptyBody)
    const answer: PushTestAnswer = { sent: await notifier.sendTest(profile) }
    return c.json(answer)
  })

  return routes
}
