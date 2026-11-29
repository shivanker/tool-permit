// The entry for Vercel, which looks for a Hono app as the default export of
// src/index.ts and runs it as one function.
//
// If the configuration is wrong, loadConfig() throws here and every request
// fails: nothing is served with a half-read configuration.

import { attachDatabasePool } from '@vercel/functions'
import { createApp } from './app.ts'
import { loadConfig } from './config.ts'
import { createLogger } from './core/log.ts'
import { createPool } from './db.ts'

const config = loadConfig()
const pool = createPool(config.shared.databaseUrl)
// Lets Vercel close idle connections before it freezes the instance.
attachDatabasePool(pool)

const app = createApp({ config, pool, log: createLogger() })

export default app
