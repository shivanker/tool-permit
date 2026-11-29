// Tests of the setup page, the OAuth return page and the agents page.
import { beforeEach, expect, test, vi } from 'vitest'
import { Agents } from '../src/Agents.tsx'
import { OAuthCallback } from '../src/OAuthCallback.tsx'
import { Setup } from '../src/Setup.tsx'
import { button, click, fakeApi, flush, render, signedIn, type } from './helpers.tsx'

// The passkey ceremony needs a real authenticator, so the tests replace the
// module that talks to Better Auth and check what the pages hand to it.
const auth = vi.hoisted(() => ({
  registerWithSetupToken: vi.fn(),
  addPasskey: vi.fn(),
  signInWithPasskey: vi.fn(),
  signOut: vi.fn(),
}))
vi.mock('../src/auth.ts', () => auth)

beforeEach(() => {
  for (const fn of Object.values(auth)) fn.mockReset()
})

// ---- Setup link -------------------------------------------------------------

const TOKEN = 'tok_' + 'Q'.repeat(43)

test('the setup page takes the token from the fragment, clears the address bar, and passes it as context', async () => {
  window.history.replaceState(null, '', `/setup#${TOKEN}`)
  const log = fakeApi({})
  auth.registerWithSetupToken.mockResolvedValue({ ok: true })
  auth.addPasskey.mockResolvedValue({ ok: true })
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()

  // Gone from the address bar (and so from the history entry) before any tap.
  expect(window.location.hash).toBe('')
  expect(window.location.href).not.toContain(TOKEN)
  expect(window.location.pathname).toBe('/setup')

  await click(button(container, 'Create a passkey'))
  expect(auth.registerWithSetupToken).toHaveBeenCalledExactlyOnceWith(TOKEN)
  // The page itself sends the token nowhere else.
  expect(JSON.stringify(log)).not.toContain(TOKEN)

  // Then it offers a backup passkey, added while signed in, without the token.
  expect(container.textContent).toContain('Add a backup passkey')
  await click(button(container, 'Add a backup passkey'))
  expect(auth.addPasskey).toHaveBeenCalledExactlyOnceWith()
  expect(container.textContent).toContain('The backup passkey is added.')
})

test('the setup token is not kept in storage', async () => {
  window.history.replaceState(null, '', `/setup#${TOKEN}`)
  auth.registerWithSetupToken.mockResolvedValue({ ok: true })
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()
  await click(button(container, 'Create a passkey'))
  const stored = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })
  expect(stored).not.toContain(TOKEN)
})

test('a used, expired or wrong setup link says so clearly', async () => {
  window.history.replaceState(null, '', `/setup#${TOKEN}`)
  auth.registerWithSetupToken.mockResolvedValue({
    ok: false,
    cancelled: false,
    code: 'BAD_REQUEST',
    message: 'invalid setup token',
  })
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()
  await click(button(container, 'Create a passkey'))
  expect(container.textContent).toMatch(/This setup link does not work/)
  expect(container.textContent).toMatch(/used already/)
  expect(container.textContent).toMatch(/24 hours/)
  expect(button(container, 'Create a passkey')).toBeUndefined()
})

test('a cancelled passkey prompt keeps the link usable', async () => {
  window.history.replaceState(null, '', `/setup#${TOKEN}`)
  auth.registerWithSetupToken
    .mockResolvedValueOnce({ ok: false, cancelled: true, code: 'ERROR_CEREMONY_ABORTED', message: 'cancelled' })
    .mockResolvedValueOnce({ ok: true })
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()
  await click(button(container, 'Create a passkey'))
  expect(container.textContent).toMatch(/Try again/)
  await click(button(container, 'Create a passkey'))
  expect(auth.registerWithSetupToken).toHaveBeenCalledTimes(2)
  expect(auth.registerWithSetupToken).toHaveBeenLastCalledWith(TOKEN)
})

test('the setup page without a token explains what is missing', async () => {
  window.history.replaceState(null, '', '/setup')
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()
  expect(container.textContent).toMatch(/needs the whole setup link/)
  expect(button(container, 'Create a passkey')).toBeUndefined()
})

// ---- OAuth return -----------------------------------------------------------

test('the OAuth return page posts the query and clears it from the address bar', async () => {
  const query = 'state=st-1&code=4%2F0Ab_code&scope=email&iss=https%3A%2F%2Faccounts.google.com'
  window.history.replaceState(null, '', `/oauth/callback?${query}`)
  const log = fakeApi({ 'POST /api/oauth/finish': { body: { connectionId: 'c1' } } })
  const { container } = render(signedIn(<OAuthCallback />))
  await flush()
  expect(window.location.search).toBe('')
  expect(window.location.href).not.toContain('code=')
  expect(log).toEqual([
    { method: 'POST', path: '/api/oauth/finish', body: { query }, contentType: 'application/json' },
  ])
  expect(container.textContent).toMatch(/Connected/)
})

test('the OAuth return page explains a different Google account', async () => {
  window.history.replaceState(null, '', '/oauth/callback?state=s&code=c')
  fakeApi({ 'POST /api/oauth/finish': { status: 409, body: { error: 'conflict', code: 'other_account' } } })
  const { container } = render(signedIn(<OAuthCallback />))
  await flush()
  expect(container.textContent).toMatch(/different Google account than this connection uses/)
})

// ---- Agents -----------------------------------------------------------------

test('a new agent’s key is shown once, and is gone after leaving the page', async () => {
  const KEY = 'tpk_' + 'k'.repeat(43)
  const agent = { id: 'a1', name: 'laptop', disabled: false, createdAt: new Date().toISOString(), grants: [] }
  let agents: (typeof agent)[] = []
  const log = fakeApi({
    'GET /api/agents': () => ({ body: { agents } }),
    'GET /api/connections': { body: { connections: [] } },
    'POST /api/agents': () => {
      agents = [agent]
      return { body: { agent, key: KEY, mcpUrl: 'https://mcp.permit.example/mcp/sam' } }
    },
  })
  const page = render(signedIn(<Agents />))
  await flush()
  await type(page.container.querySelector('#agent-name'), 'laptop')
  await click(button(page.container, 'Create'))

  expect(log.find((r) => r.method === 'POST')?.body).toEqual({ name: 'laptop' })
  expect(page.container.textContent).toContain(KEY)
  expect(page.container.textContent).toContain('https://mcp.permit.example/mcp/sam')
  expect(page.container.textContent).toMatch(/not shown again/)
  expect(button(page.container, 'Copy key')).toBeDefined()
  expect(button(page.container, 'Copy address')).toBeDefined()
  // Nothing of the key is kept in the browser's storage.
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(KEY)

  // Leave the page and come back: the list has the agent, but not its key.
  page.unmount()
  const again = render(signedIn(<Agents />))
  await flush()
  expect(again.container.textContent).toContain('laptop')
  expect(again.container.textContent).not.toContain(KEY)
})

test('an agent’s connections are set with PUT grants, and it can be disabled', async () => {
  const agent = { id: 'a1', name: 'laptop', disabled: false, createdAt: new Date().toISOString(), grants: ['c1'] }
  const connection = (id: string, name: string) => ({
    id,
    name,
    kind: 'gmail',
    url: 'https://gmailmcp.googleapis.com/mcp/v1',
    status: 'connected',
    account: `${name}@example.com`,
    tools: [],
    toolChanges: [],
    createdAt: new Date().toISOString(),
  })
  const log = fakeApi({
    'GET /api/agents': { body: { agents: [agent] } },
    'GET /api/connections': { body: { connections: [connection('c1', 'work'), connection('c2', 'home')] } },
    'PUT /api/agents/a1/grants': { body: {} },
    'POST /api/agents/a1/disable': { body: {} },
  })
  const { container } = render(signedIn(<Agents />))
  await flush()
  const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
  expect(boxes.map((b) => b.checked)).toEqual([true, false])
  await click(boxes[1])
  await click(button(container, 'Disable'))
  expect(log.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path, r.body])).toEqual([
    ['PUT', '/api/agents/a1/grants', { connectionIds: ['c1', 'c2'] }],
    ['POST', '/api/agents/a1/disable', {}],
  ])
})
