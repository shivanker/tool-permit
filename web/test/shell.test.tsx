// Tests of the app shell (sign-in, queue) and the connections page.
import { expect, test } from 'vitest'
import App from '../src/App.tsx'
import { Connections } from '../src/Connections.tsx'
import { button, buttons, choose, click, fakeApi, flush, me, render, sampleCall, signedIn } from './helpers.tsx'

test('signed out (401 from /api/me), the app offers only the passkey sign-in', async () => {
  fakeApi({ 'GET /api/me': { status: 401, body: { error: 'signed out' } } })
  const { container } = render(<App />)
  await flush()
  expect(buttons(container)).toEqual(['Sign in with a passkey'])
  expect(container.querySelector('input')).toBeNull()
})

test('a server that cannot be reached does not look like a sign-out', async () => {
  fakeApi({ 'GET /api/me': { status: 503, body: { error: 'down' } } })
  const { container } = render(<App />)
  await flush()
  expect(container.textContent).toContain('Cannot reach tool-permit')
  expect(button(container, 'Sign in with a passkey')).toBeUndefined()
})

test('the queue lists the open calls newest first, each opening its card', async () => {
  const older = sampleCall({ id: '11111111-0000-4000-8000-000000000001', agent: 'older', createdAt: new Date(Date.now() - 600_000).toISOString() })
  const newer = sampleCall({ id: '22222222-0000-4000-8000-000000000002', agent: 'newer', createdAt: new Date(Date.now() - 60_000).toISOString() })
  fakeApi({
    'GET /api/me': { body: me },
    'GET /api/calls?view=open': { body: { calls: [older, newer], nextBefore: null } },
  })
  const { container } = render(<App />)
  await flush()
  const rows = [...container.querySelectorAll('.history li')]
  expect(rows.map((row) => row.querySelector('.note span')?.textContent)).toEqual(['newer', 'older'])
  expect(rows[0].querySelector('a')?.getAttribute('href')).toBe(`/calls/${newer.id}`)
  expect(container.querySelector('.count')?.textContent).toBe('2')
})

const noRules = { 'GET /api/rules': { body: { rules: [] } }, 'GET /api/agents': { body: { agents: [] } } }
const gmail = (more = {}) => ({
  id: 'c1',
  name: 'work',
  kind: 'gmail',
  auth: 'oauth',
  url: 'https://gmailmcp.googleapis.com/mcp/v1',
  status: 'connected',
  account: 'sam@example.com',
  tools: [{ name: 'send_message', exposedAs: 'work__send_message', action: 'ask' }],
  toolChanges: [],
  createdAt: new Date().toISOString(),
  ...more,
})

test('a connection’s tool rule for all agents is set with PUT /api/rules', async () => {
  const log = fakeApi({
    ...noRules,
    'GET /api/connections': { body: { connections: [gmail()] } },
    'PUT /api/rules': { body: {} },
  })
  const { container } = render(signedIn(<Connections />))
  await flush()
  expect(container.textContent).toContain('sam@example.com')
  expect(container.textContent).toContain('https://gmailmcp.googleapis.com/mcp/v1')
  await choose(container.querySelector('select[aria-label="Rule for send_message"]'), 'allow')
  await flush()
  expect(log.find((r) => r.method === 'PUT')?.body).toEqual({
    agentId: null,
    connectionId: 'c1',
    tool: 'send_message',
    match: null,
    action: 'allow',
    note: null,
  })
})

test('tool changes are acknowledged, a lapsed sign-in offers "Connect again", and delete asks first', async () => {
  const log = fakeApi({
    ...noRules,
    'GET /api/connections': {
      body: {
        connections: [
          gmail({
            status: 'needs_reauth',
            toolChanges: [{ id: 't1', tool: 'send_message', kind: 'changed', seenAt: new Date().toISOString() }],
          }),
        ],
      },
    },
    'POST /api/connections/c1/tool-changes/acknowledge': { body: {} },
    'DELETE /api/connections/c1': { body: {} },
  })
  const { container } = render(signedIn(<Connections />))
  await flush()
  expect(container.textContent).toMatch(/needs sign-in/)
  expect(button(container, 'Connect again')).toBeDefined()
  await click(button(container, 'I have seen this'))
  await click(button(container, 'Delete…'))
  // Nothing is deleted until the second tap.
  expect(log.some((r) => r.method === 'DELETE')).toBe(false)
  await click(button(container, 'Delete'))
  expect(log.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path])).toEqual([
    ['POST', '/api/connections/c1/tool-changes/acknowledge'],
    ['DELETE', '/api/connections/c1'],
  ])
})
