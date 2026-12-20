// The kinds that use a stored key have no tool server: nothing of the sign-in
// and of the MCP client may run for them.

import { afterAll, beforeAll, expect, test } from 'vitest'
import { createCall, getCall } from '../../src/core/calls.ts'
import { createLogger } from '../../src/core/log.ts'
import { grant, makeAgent, setRule } from '../core/fixtures.ts'
import { makeApiConnection } from '../helpers/api-connection.ts'
import { type Harness, startHarness } from './harness.ts'

let h: Harness

beforeAll(async () => {
  h = await startHarness()
})
afterAll(async () => {
  await h.stop()
})

test('a sign-in and a fetch of the tool list are refused', async () => {
  const connection = await makeApiConnection(h.db.pool, 'alice', 'github', 'github')
  await expect(h.executor.startConnect('alice', connection.id, 'session-1')).rejects.toMatchObject({ code: 'wrong_kind' })
  await expect(h.executor.refreshTools('alice', connection.id)).rejects.toMatchObject({ code: 'wrong_kind' })
})

test('a call fails before anything is sent', async () => {
  const deps = { config: h.config.shared, pool: h.db.pool, log: createLogger(() => {}) }
  const connection = await makeApiConnection(h.db.pool, 'alice', 'vercel', 'vercel')
  const agentId = await makeAgent(h.db.pool, 'alice', 'bot')
  await grant(h.db.pool, 'alice', agentId, connection.id)
  await setRule(h.db.pool, 'alice', { connectionId: connection.id, action: 'allow' })
  const created = await createCall(deps, { profile: 'alice', agentId, connectionId: connection.id, tool: 'request', arguments: { method: 'GET', path: '/v9/projects' } })
  if (!created.ok) throw new Error(created.reason)
  await h.executor.run('alice', created.call.id)
  expect(await getCall(deps, 'alice', created.call.id)).toMatchObject({ status: 'failed', error: 'kind_not_supported', dispatchedAt: null })
})
