// The entry for Node (Docker): node src/node.ts
//
// At start it runs the migrations (unless SKIP_MIGRATE=1), then serves the
// app with @hono/node-server, runs the daily job once a day, and shuts down
// cleanly on SIGTERM. On Vercel, src/index.ts is the entry instead, and
// Vercel's cron runs the daily job.

import type { Server } from 'node:http'
import { type Http2Bindings, type HttpBindings, serve } from '@hono/node-server'
import { createApp } from './create-app.ts'
import { loadConfig } from './config.ts'
import { createLogger, errorName, type Logger } from './core/log.ts'
import { prune } from './core/prune.ts'
import type { Deps } from './core/types.ts'
import { createPool } from './db.ts'
import { pruneLogin } from './decide/auth.ts'
import { migrate, syncProfiles } from './migrate.ts'

type Fetch = (request: Request, env: HttpBindings | Http2Bindings) => Response | Promise<Response>

/**
 * The client's address, for the login's rate limit, which reads it from
 * X-Forwarded-For. Whoever connects can send that header, so unless a
 * reverse proxy in front sets it (TRUST_PROXY=1), the headers the client sent
 * are removed and X-Forwarded-For is set to the address of the socket.
 */
export function withClientAddress(fetch: Fetch, trustProxy: boolean): Fetch {
  if (trustProxy) return fetch
  return (request, env) => {
    const headers = new Headers(request.headers)
    headers.delete('x-forwarded-for')
    headers.delete('forwarded')
    headers.delete('x-real-ip')
    let peer = env.incoming.socket.remoteAddress ?? ''
    // An IPv4 client on a dual-stack socket shows as ::ffff:1.2.3.4.
    if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(peer)) peer = peer.slice(7)
    if (peer !== '') headers.set('x-forwarded-for', peer)
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
    // A new Request, because a Request's headers cannot be replaced. The body
    // stream and the signal (which fires when the client goes away) carry over.
    const copy = new Request(request.url, {
      method: request.method,
      headers,
      body: hasBody ? request.body : null,
      signal: request.signal,
      duplex: 'half',
    })
    return fetch(copy, env)
  }
}

export interface ListenOptions {
  fetch: Fetch
  port: number
  hostname: string
  trustProxy: boolean
}

/** Serves `fetch` over HTTP. Resolves when the server listens. */
export function listen(options: ListenOptions): Promise<Server> {
  return new Promise((resolve) => {
    const server = serve(
      { fetch: withClientAddress(options.fetch, options.trustProxy), port: options.port, hostname: options.hostname },
      () => resolve(server as Server),
    )
  })
}

/** The daily job. Another job can be added here; each one's failure is logged and does not stop the others. */
async function dailyJob(deps: Deps): Promise<void> {
  try {
    deps.log.info('pruned', await prune(deps))
    // The login's own left-overs: expired challenges, sessions and setup tickets.
    deps.log.info('pruned_login', { ...(await pruneLogin(deps)) })
  } catch (error) {
    deps.log.error('prune_failed', { error: errorName(error) })
  }
}

const DAY_MS = 24 * 60 * 60 * 1000
// How long a shutdown waits for requests in flight; an agent's hold lasts up
// to 50 s. Compose gives the container 60 s before it kills it.
const SHUTDOWN_GRACE_MS = 55_000

async function runMigrations(databaseUrl: string, profiles: Parameters<typeof syncProfiles>[1], log: Logger) {
  // The direct URL, as in `cli.ts migrate`.
  const pool = createPool(databaseUrl)
  try {
    const applied = await migrate(pool)
    await syncProfiles(pool, profiles)
    log.info('migrated', { applied: applied.join(',') || 'nothing new', profiles: profiles.length })
  } finally {
    await pool.end()
  }
}

async function main(log: Logger): Promise<void> {
  const config = loadConfig()
  if (!config.shared.skipMigrate) {
    await runMigrations(config.shared.databaseUrlUnpooled, config.shared.profiles, log)
  }

  const pool = createPool(config.shared.databaseUrl)
  const deps: Deps = { config: config.shared, pool, log }
  const app = createApp({ config, pool, log })
  const server = await listen({
    fetch: app.fetch,
    port: config.shared.port,
    hostname: '0.0.0.0',
    trustProxy: config.shared.trustProxy,
  })
  log.info('listening', { port: config.shared.port, trustProxy: config.shared.trustProxy })

  // The daily job: a minute after start, then every 24 hours. unref() lets
  // the process end without waiting for the timers.
  let running = false
  const daily = () => {
    if (running) return
    running = true
    void dailyJob(deps).finally(() => {
      running = false
    })
  }
  const first = setTimeout(daily, 60_000)
  const every = setInterval(daily, DAY_MS)
  first.unref()
  every.unref()

  let stopping = false
  const stop = (signal: string) => {
    if (stopping) return
    stopping = true
    log.info('stopping', { signal })
    clearTimeout(first)
    clearInterval(every)
    // Stop accepting connections; let the requests in flight finish.
    server.close(() => {
      void pool.end().finally(() => process.exit(0))
    })
    server.closeIdleConnections()
    setTimeout(() => {
      log.warn('stop_forced', {})
      server.closeAllConnections()
    }, SHUTDOWN_GRACE_MS).unref()
  }
  process.on('SIGTERM', () => stop('SIGTERM'))
  process.on('SIGINT', () => stop('SIGINT'))
}

// Runs only as the entry (node src/node.ts), not when a test imports this file.
if (import.meta.main) {
  const log = createLogger()
  main(log).catch((error: unknown) => {
    // A ConfigError's message names the variable and never its value.
    log.error('start_failed', { error: errorName(error) })
    console.error(error instanceof Error ? error.message : 'failed')
    process.exit(1)
  })
}
