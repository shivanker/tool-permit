// The agents' MCP endpoint, mounted at /mcp. A placeholder until the submit
// piece lands. It refuses everything.

import { Hono } from 'hono'
import type { Deps, Runner } from '../core/types.ts'

export function createSubmitRoutes(_deps: Deps, _runner: Runner): Hono {
  const mcp = new Hono()
  mcp.all('*', (c) => c.json({ error: 'not available' }, 503))
  return mcp
}
