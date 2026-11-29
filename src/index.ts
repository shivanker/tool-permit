// The entry for Vercel, which looks for a Hono app as the default export of
// src/index.ts and runs it as one function.
//
// If the configuration is wrong, loadConfig() throws here and every request
// fails: nothing is served with a half-read configuration.

import { attachDatabasePool, waitUntil } from '@vercel/functions'
import { Hono } from 'hono'
import { createApp } from './create-app.ts'
import { loadConfig } from './config.ts'
import { createLogger } from './core/log.ts'
import { createPool } from './db.ts'

const config = loadConfig()
const pool = createPool(config.shared.databaseUrl)
// Lets Vercel close idle connections before it freezes the instance.
attachDatabasePool(pool)

// Vercel accepts this file as the entry only if it imports hono itself, so
// a Hono made here hands every request to the app that create-app.ts builds.
// waitUntil: a run that an agent's request started may still be sending when
// the request has been answered; Vercel must not freeze the instance before
// the run has stored its outcome.
const inner = createApp({ config, pool, log: createLogger(), background: (work) => waitUntil(work) })
const app = new Hono()
app.all('*', (c) => inner.fetch(c.req.raw))

export default app
