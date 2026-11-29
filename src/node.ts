// The entry for Node (Docker): serves the app with @hono/node-server.
// On Vercel, src/index.ts is the entry and the CDN serves public/.

import { serve } from '@hono/node-server'
import { createApp } from './create-app.ts'
import { loadConfig } from './config.ts'
import { createLogger } from './core/log.ts'
import { createPool } from './db.ts'

const config = loadConfig()
const log = createLogger()
const pool = createPool(config.shared.databaseUrl)
const app = createApp({ config, pool, log })

const server = serve({ fetch: app.fetch, port: config.shared.port, hostname: '0.0.0.0' }, (info) => {
  log.info('listening', { port: info.port })
})

const stop = () => {
  server.close(() => {
    void pool.end().then(() => process.exit(0))
  })
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
