// The service worker shows a notification for each push message from
// tool-permit, and opens the call when the owner taps it. It caches
// nothing: the app needs the server to approve anything.
//
// The payload is `PushPayload` in src/decide/api-types.ts:
// { title, body, url }, where url is a path of this app such as /calls/<id>.
// It names the agent, the connection and the tool, never the arguments.

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

/** A path of this app, or '/'. A push can only ever open this app. */
function appUrl(url) {
  try {
    const parsed = new URL(typeof url === 'string' ? url : '/', self.location.origin)
    return parsed.origin === self.location.origin ? parsed.href : self.location.origin + '/'
  } catch {
    return self.location.origin + '/'
  }
}

self.addEventListener('push', (event) => {
  let message = {}
  try {
    message = event.data ? event.data.json() : {}
  } catch {
    message = {}
  }
  const url = appUrl(message.url)
  event.waitUntil(
    self.registration.showNotification(
      typeof message.title === 'string' && message.title ? message.title : 'tool-permit',
      {
        body: typeof message.body === 'string' && message.body ? message.body : 'A call is waiting for you.',
        // One notification per call: a second push for the same call replaces it.
        tag: url,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        data: { url },
      },
    ),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = appUrl(event.notification.data?.url)
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const client of windows) {
        if ('focus' in client) {
          await client.focus()
          if ('navigate' in client) await client.navigate(url)
          return
        }
      }
      await self.clients.openWindow(url)
    })(),
  )
})
