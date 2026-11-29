// The owner's API, mounted at /api. A placeholder until the decide piece lands.

import { Hono } from 'hono'
import type { Deps, Executor } from '../core/types.ts'
import type { Auth } from './auth.ts'

export function createDecideRoutes(_deps: Deps, _executor: Executor, auth: Auth): Hono {
  const api = new Hono()
  api.get('/health', (c) => c.json({ ok: true }))
  api.route('/auth', auth.routes)
  return api
}
