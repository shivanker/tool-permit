// The security headers. Every answer of the server passes through
// securityHeaders(), so they are set in this one place, the same on Vercel
// and in Docker.
//
// Two sets:
// - The app host name (the owner's browser): a strict content security
//   policy that allows only this origin, and headers that keep other sites
//   from framing, embedding or reading the app.
// - The agents' host name, and any other host name: nothing is a page there,
//   so the policy allows nothing at all.
//
// The headers are set directly rather than with Hono's secureHeaders(): that
// middleware adds headers we did not choose (X-Frame-Options, X-XSS-Protection,
// Origin-Agent-Cluster and more) and sends HSTS on http too.

import type { MiddlewareHandler } from 'hono'

/** The policy that the built web app runs under (web/README.md lists it too). */
export const APP_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

export const AGENT_CSP = "default-src 'none'; frame-ancestors 'none'"

// Browser features the app does not use are off. Passkeys (publickey-
// credentials-*) and copying an agent's key (clipboard-write) stay on for the
// app's own origin and nowhere else.
export const PERMISSIONS_POLICY = [
  'accelerometer=()',
  'autoplay=()',
  'camera=()',
  'clipboard-read=()',
  'clipboard-write=(self)',
  'display-capture=()',
  'encrypted-media=()',
  'fullscreen=()',
  'geolocation=()',
  'gyroscope=()',
  'hid=()',
  'idle-detection=()',
  'magnetometer=()',
  'microphone=()',
  'midi=()',
  'payment=()',
  'picture-in-picture=()',
  'publickey-credentials-create=(self)',
  'publickey-credentials-get=(self)',
  'screen-wake-lock=()',
  'serial=()',
  'usb=()',
  'xr-spatial-tracking=()',
].join(', ')

// Two years; no includeSubDomains, because the app may sit on a subdomain of
// a domain whose other names are not ours to force onto https.
export const HSTS = 'max-age=63072000'

export interface HeaderOptions {
  appOrigin: string
  mcpOrigin: string
}

/**
 * Middleware that sets the security headers on every answer, after the rest
 * of the app has made it: also on a 404, on an error answer and on a refusal
 * of the host check, because Hono turns those into an answer before this
 * middleware's `await next()` returns.
 */
export function securityHeaders(options: HeaderOptions): MiddlewareHandler {
  const appHost = new URL(options.appOrigin).host
  const mcpHost = new URL(options.mcpOrigin).host
  const https = new URL(options.appOrigin).protocol === 'https:'

  return async (c, next) => {
    await next()
    // A Response made by fetch() or Response.redirect() has headers that
    // cannot change; copy it into one whose headers can.
    try {
      c.res.headers.set('X-Content-Type-Options', 'nosniff')
    } catch {
      c.res = new Response(c.res.body, c.res)
    }
    const headers = c.res.headers
    const forAgents = c.req.path === '/mcp' || c.req.path.startsWith('/mcp/')
    // In development the two origins can be the same; then the path decides.
    const forApp = appHost === mcpHost ? !forAgents : c.req.header('host') === appHost

    headers.set('X-Content-Type-Options', 'nosniff')
    if (!forApp) {
      headers.set('Content-Security-Policy', AGENT_CSP)
      headers.set('Cache-Control', 'no-store')
      return
    }
    headers.set('Content-Security-Policy', APP_CSP)
    headers.set('Referrer-Policy', 'no-referrer')
    headers.set('Cross-Origin-Opener-Policy', 'same-origin')
    headers.set('Cross-Origin-Resource-Policy', 'same-origin')
    headers.set('Permissions-Policy', PERMISSIONS_POLICY)
    if (https) headers.set('Strict-Transport-Security', HSTS)
    // The static files set their own caching. Everything else (the API, 404s,
    // errors) is never stored by a browser or a proxy, whatever a library set.
    const isApi = c.req.path === '/api' || c.req.path.startsWith('/api/')
    if (isApi || !headers.has('Cache-Control')) headers.set('Cache-Control', 'no-store')
  }
}
