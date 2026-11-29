// Push notifications on this device: the browser subscribes with the server's
// VAPID key (from /api/me), and the server sends a notification for each call
// that waits for the owner. The text names the agent, the connection and the
// tool, never the arguments.

import { useCallback, useEffect, useState } from 'react'
import { api, type PushSubscriptionBody } from './api'

export type PushState =
  | { kind: 'checking' }
  | { kind: 'unsupported'; hint: string }
  | { kind: 'blocked' }
  | { kind: 'off' }
  | { kind: 'on' }

const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent)

function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4))
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

function sameBytes(a: ArrayBuffer | null, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.length) return false
  const view = new Uint8Array(a)
  return view.every((byte, i) => byte === b[i])
}

/**
 * Exactly the fields the API takes. PushSubscription.toJSON() also has
 * `expirationTime`, and the server refuses fields it does not know.
 */
function body(subscription: PushSubscription): PushSubscriptionBody {
  const json = subscription.toJSON()
  return {
    endpoint: subscription.endpoint,
    keys: { p256dh: json.keys?.p256dh ?? '', auth: json.keys?.auth ?? '' },
  }
}

async function currentState(): Promise<PushState> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return {
      kind: 'unsupported',
      hint: IOS
        ? 'To get notifications on iPhone or iPad, add this app to the Home Screen (Share, then Add to Home Screen), and open it from there.'
        : 'This browser cannot show push notifications.',
    }
  }
  if (Notification.permission === 'denied') return { kind: 'blocked' }
  const registration = await navigator.serviceWorker.ready
  const subscription = await registration.pushManager.getSubscription()
  if (!subscription) return { kind: 'off' }
  // The server may have lost the device, for example after a reset, so
  // send it again. Adding a known device changes nothing.
  await api.subscribe(body(subscription)).catch(() => undefined)
  return { kind: 'on' }
}

/**
 * Asks for permission and subscribes. Safari wants both right after the tap,
 * so the caller loads the server key before.
 */
async function subscribe(key: string): Promise<void> {
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') {
    throw new Error('Notifications are not allowed on this device.')
  }
  const serverKey = base64UrlToBytes(key)
  const registration = await navigator.serviceWorker.ready
  let subscription = await registration.pushManager.getSubscription()
  // A subscription for another server key cannot get this server's messages.
  if (subscription && !sameBytes(subscription.options.applicationServerKey, serverKey)) {
    await subscription.unsubscribe()
    subscription = null
  }
  subscription ??= await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: serverKey,
  })
  await api.subscribe(body(subscription))
}

async function unsubscribe(): Promise<void> {
  const registration = await navigator.serviceWorker.ready
  const subscription = await registration.pushManager.getSubscription()
  if (subscription) {
    await api.unsubscribe(subscription.endpoint).catch(() => undefined)
    await subscription.unsubscribe()
  }
}

/**
 * The push state of this device, and the actions that change it.
 * `serverKey` is the VAPID public key from /api/me, or null when the
 * deployment has no push keys.
 */
export function usePush(serverKey: string | null) {
  const [state, setState] = useState<PushState>({ kind: 'checking' })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setState(await currentState().catch(() => ({ kind: 'off' }) as const))
  }, [])

  useEffect(() => {
    let current = true
    currentState()
      .catch(() => ({ kind: 'off' }) as const)
      .then((next) => {
        if (current) setState(next)
      })
    return () => {
      current = false
    }
  }, [])

  const run = useCallback(
    async (action: () => Promise<string | null>) => {
      setBusy(true)
      setMessage(null)
      try {
        setMessage(await action())
      } catch (e) {
        setMessage(e instanceof Error ? e.message : String(e))
      } finally {
        setBusy(false)
        await refresh()
      }
    },
    [refresh],
  )

  return {
    state: serverKey === null ? ({ kind: 'unsupported', hint: 'This tool-permit has no push keys, so it sends no notifications.' } as const) : state,
    busy,
    message,
    turnOn: () =>
      run(async () => {
        if (serverKey === null) return 'This tool-permit sends no notifications.'
        await subscribe(serverKey)
        return null
      }),
    turnOff: () => run(async () => (await unsubscribe(), 'Notifications are off for this device.')),
    test: () =>
      run(async () => {
        const answer = (await api.pushTest()) as { sent?: unknown } | undefined
        // The contract does not type this answer; use the count if there is one.
        const sent = typeof answer?.sent === 'number' ? answer.sent : null
        if (sent === null) return 'Sent a test notification.'
        return sent > 0
          ? `Sent a test notification to ${sent} ${sent === 1 ? 'device' : 'devices'}.`
          : 'No device gets notifications yet.'
      }),
  }
}
