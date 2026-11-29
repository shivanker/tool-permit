// Push messages to the owner's devices. See docs/design.md, "Push".
//
// When an agent's call is held for the owner, the agents' endpoint calls
// notify(profile, call), which sends one Web Push message to each device
// that the profile subscribed. The owner's API sends a test message with
// sendTest(profile).
//
// What this file keeps:
// - A message goes only to the subscriptions of the call's own profile.
// - Its text names the agent, the connection and the tool, and nothing else:
//   no arguments, no account address, no result. Push services and lock
//   screens are not places for the content of a mail.
// - It never throws and never makes the caller wait long: every send has a
//   5 s deadline and they run in parallel. A failure is logged with its HTTP
//   status only.
// - A subscription's endpoint is a secret of the device (anyone who has it,
//   with the keys, can send to the device), so it is never logged.
// - A subscription that the push service says is gone (404 or 410) is deleted.
//
// The encryption (RFC 8291) and the VAPID signature (RFC 8292) are done by
// the `web-push` package.

import { sendNotification } from 'web-push'
import type { RequestOptions } from 'web-push'
import type { Call } from './calls.ts'
import { errorName } from './log.ts'
import type { Deps } from './types.ts'

/**
 * The JSON that the service worker shows as a notification. The same shape as
 * PushPayload in src/decide/api-types.ts (core does not import from decide;
 * test/api/push.test.ts checks that the two agree).
 */
export interface PushPayload {
  title: string
  body: string
  /** A path of the app, for example `/calls/<id>`. */
  url: string
}

/** How long one send may take before it counts as failed. */
export const PUSH_TIMEOUT_MS = 5_000

/** A device's subscription, as stored in push_subscriptions. */
export interface PushTarget {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

/**
 * Sends one message to one device. The default is web-push's
 * sendNotification; tests pass their own, so that no test sends a real push.
 * It rejects with an error that has `statusCode` when the push service
 * answered with an error status.
 */
export type PushSender = (target: PushTarget, payload: string, options: RequestOptions) => Promise<unknown>

export interface Notifier {
  /**
   * A call of `profile` is waiting for the owner. Sends a message to the
   * profile's devices. Never throws. Resolves when every send has finished or
   * timed out, so a caller on a serverless host can await it.
   */
  notify(profile: string, call: Pick<Call, 'id' | 'profile' | 'agentName' | 'connectionName' | 'tool'>): Promise<void>
  /** Sends a test message to the profile's devices. Never throws. Returns how many were accepted. */
  sendTest(profile: string): Promise<number>
}

/** The message for a held call. Names the agent, the connection and the tool; never the arguments. */
export function callPayload(call: Pick<Call, 'id' | 'agentName' | 'connectionName' | 'tool'>): PushPayload {
  return {
    title: `${call.agentName} is waiting for you`,
    body: `${call.agentName} wants to use ${call.tool} on ${call.connectionName}.`,
    url: `/calls/${call.id}`,
  }
}

export const TEST_PAYLOAD: PushPayload = {
  title: 'tool-permit',
  body: 'Notifications work on this device.',
  url: '/',
}

export interface NotifierOptions {
  /** Sends one message. Tests pass a fake, so that no test sends a real push. */
  send?: PushSender
  /** The deadline of one send. Tests shorten it. */
  timeoutMs?: number
}

export function createNotifier(deps: Deps, options: NotifierOptions = {}): Notifier {
  const { config, pool, log } = deps
  const timeoutMs = options.timeoutMs ?? PUSH_TIMEOUT_MS
  const send: PushSender = options.send ?? ((target, payload, requestOptions) => sendNotification(target, payload, requestOptions))

  /** Sends `payload` to each subscription of `profile`. Returns how many the push service accepted. */
  async function sendToProfile(profile: string, payload: PushPayload, kind: 'call_waiting' | 'test'): Promise<number> {
    // No keys: push is off in this deployment. Not an error.
    if (config.vapid === null) return 0
    const vapid = config.vapid

    let rows: { id: string; endpoint: string; p256dh: string; auth: string }[]
    try {
      const result = await pool.query<{ id: string; endpoint: string; p256dh: string; auth: string }>(
        'SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE profile = $1',
        [profile],
      )
      rows = result.rows
    } catch (error) {
      log.error('push_failed', { kind, profile, error: errorName(error) })
      return 0
    }
    if (rows.length === 0) return 0

    const text = JSON.stringify(payload)
    const requestOptions: RequestOptions = {
      vapidDetails: { subject: vapid.subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
      // A held call is worth waking the phone for, and is useless after it expires.
      urgency: 'high',
      TTL: config.callLifetimeSeconds,
      // web-push's timeout is the socket's idle time; withDeadline() below
      // bounds the whole send.
      timeout: timeoutMs,
    }

    const outcomes = await Promise.allSettled(
      rows.map((row) => withDeadline(timeoutMs, send({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, text, requestOptions))),
    )

    let sent = 0
    for (const [index, outcome] of outcomes.entries()) {
      const row = rows[index] as (typeof rows)[number]
      if (outcome.status === 'fulfilled') {
        sent += 1
        continue
      }
      const status = statusOf(outcome.reason)
      if (status === 404 || status === 410) {
        // The browser dropped the subscription. Delete it, by id and profile.
        try {
          await pool.query('DELETE FROM push_subscriptions WHERE id = $1 AND profile = $2', [row.id, profile])
          log.info('push_subscription_gone', { profile, subscription: row.id, status })
        } catch (error) {
          log.error('push_failed', { kind, profile, error: errorName(error) })
        }
      } else {
        log.warn('push_send_failed', { kind, profile, subscription: row.id, status, error: status === null ? errorName(outcome.reason) : null })
      }
    }
    log.info('push_sent', { kind, profile, devices: rows.length, sent })
    return sent
  }

  return {
    async notify(profile, call) {
      try {
        // A call of another profile is never announced here, whatever the caller passed.
        if (call.profile !== profile) {
          log.error('push_profile_mismatch', { profile })
          return
        }
        await sendToProfile(profile, callPayload(call), 'call_waiting')
      } catch (error) {
        log.error('push_failed', { kind: 'call_waiting', profile, error: errorName(error) })
      }
    },
    async sendTest(profile) {
      try {
        return await sendToProfile(profile, TEST_PAYLOAD, 'test')
      } catch (error) {
        log.error('push_failed', { kind: 'test', profile, error: errorName(error) })
        return 0
      }
    },
  }
}

/** The push service's HTTP status from a failed send, or null if it did not answer. */
function statusOf(reason: unknown): number | null {
  const status = typeof reason === 'object' && reason !== null ? (reason as { statusCode?: unknown }).statusCode : undefined
  return typeof status === 'number' ? status : null
}

class PushTimeout extends Error {}

/** Rejects with PushTimeout if `promise` takes longer than `ms`. */
function withDeadline<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PushTimeout('push timed out')), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}
