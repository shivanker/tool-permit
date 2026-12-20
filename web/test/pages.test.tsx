// Tests of the setup page, the settings page, the OAuth return page and the agents page.
import { beforeEach, expect, test, vi } from 'vitest'
import { Agents } from '../src/Agents.tsx'
import { OAuthCallback } from '../src/OAuthCallback.tsx'
import type { usePush } from '../src/push.ts'
import { Settings } from '../src/Settings.tsx'
import { Setup } from '../src/Setup.tsx'
import { button, click, fakeApi, flush, render, signedIn, type } from './helpers.tsx'

// The passkey ceremony needs a real authenticator, so the tests replace the
// module that talks to Better Auth and check what the pages hand to it.
const auth = vi.hoisted(() => ({
  registerWithTicket: vi.fn(),
  addPasskey: vi.fn(),
  signInWithPasskey: vi.fn(),
  signOut: vi.fn(),
}))
vi.mock('../src/auth.ts', () => auth)

beforeEach(() => {
  for (const fn of Object.values(auth)) fn.mockReset()
})

// ---- Setup link -------------------------------------------------------------

const TOKEN = 'Q'.repeat(43)
const TICKET = 'T'.repeat(43)
const START = 'POST /api/auth/setup/start'

test('the setup page takes the token from the fragment, clears the address bar, trades it for a ticket and registers with the ticket', async () => {
  window.history.replaceState(null, '', `/setup#${TOKEN}`)
  const log = fakeApi({ [START]: { body: { ticket: TICKET } } })
  auth.registerWithTicket.mockResolvedValue({ ok: true })
  auth.addPasskey.mockResolvedValue({ ok: true })
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()

  // Gone from the address bar (and so from the history entry) before any tap.
  expect(window.location.hash).toBe('')
  expect(window.location.href).not.toContain(TOKEN)
  expect(window.location.pathname).toBe('/setup')
  // Nothing is sent before the tap.
  expect(log).toEqual([])

  await click(button(container, 'Create a passkey'))
  // The token goes to the start route, in a JSON body, and nowhere else.
  expect(log).toEqual([{ method: 'POST', path: '/api/auth/setup/start', body: { token: TOKEN }, contentType: 'application/json' }])
  // The registration gets the ticket, never the token.
  expect(auth.registerWithTicket).toHaveBeenCalledExactlyOnceWith(TICKET)

  // Then it offers a backup passkey, added while signed in, without either.
  expect(container.textContent).toContain('Add a backup passkey')
  await click(button(container, 'Add a backup passkey'))
  expect(auth.addPasskey).toHaveBeenCalledExactlyOnceWith()
  expect(container.textContent).toContain('The backup passkey is added.')
  expect(log).toHaveLength(1)
})

test('the setup token is not kept in storage', async () => {
  window.history.replaceState(null, '', `/setup#${TOKEN}`)
  fakeApi({ [START]: { body: { ticket: TICKET } } })
  auth.registerWithTicket.mockResolvedValue({ ok: true })
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()
  await click(button(container, 'Create a passkey'))
  const stored = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })
  expect(stored).not.toContain(TOKEN)
  expect(stored).not.toContain(TICKET)
})

test('a used, expired or wrong setup link says so clearly, and the passkey prompt is not opened', async () => {
  window.history.replaceState(null, '', `/setup#${TOKEN}`)
  fakeApi({ [START]: { status: 401, body: { error: 'not allowed' } } })
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()
  await click(button(container, 'Create a passkey'))
  expect(auth.registerWithTicket).not.toHaveBeenCalled()
  expect(container.textContent).toMatch(/This setup link does not work/)
  expect(container.textContent).toMatch(/used already/)
  expect(container.textContent).toMatch(/24 hours/)
  expect(button(container, 'Create a passkey')).toBeUndefined()
})

test('a refused registration says the link does not work', async () => {
  window.history.replaceState(null, '', `/setup#${TOKEN}`)
  fakeApi({ [START]: { body: { ticket: TICKET } } })
  auth.registerWithTicket.mockResolvedValue({ ok: false, cancelled: false, code: 'UNAUTHORIZED', message: 'not allowed' })
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()
  await click(button(container, 'Create a passkey'))
  expect(container.textContent).toMatch(/This setup link does not work/)
})

test('a start that fails for another reason (rate limit, server error) keeps the link usable', async () => {
  window.history.replaceState(null, '', `/setup#${TOKEN}`)
  let answers = 0
  fakeApi({ [START]: () => (++answers === 1 ? { status: 429, body: { message: 'Too many requests' } } : { body: { ticket: TICKET } }) })
  auth.registerWithTicket.mockResolvedValue({ ok: true })
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()
  await click(button(container, 'Create a passkey'))
  expect(container.textContent).toMatch(/Try again/)
  expect(auth.registerWithTicket).not.toHaveBeenCalled()
  await click(button(container, 'Create a passkey'))
  expect(auth.registerWithTicket).toHaveBeenCalledExactlyOnceWith(TICKET)
})

test('a cancelled passkey prompt keeps the link usable, and the next try gets a new ticket', async () => {
  window.history.replaceState(null, '', `/setup#${TOKEN}`)
  const log = fakeApi({ [START]: { body: { ticket: TICKET } } })
  auth.registerWithTicket
    .mockResolvedValueOnce({ ok: false, cancelled: true, code: 'ERROR_CEREMONY_ABORTED', message: 'cancelled' })
    .mockResolvedValueOnce({ ok: true })
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()
  await click(button(container, 'Create a passkey'))
  expect(container.textContent).toMatch(/Try again/)
  await click(button(container, 'Create a passkey'))
  expect(auth.registerWithTicket).toHaveBeenCalledTimes(2)
  expect(log.filter((r) => r.path === '/api/auth/setup/start')).toHaveLength(2)
  expect(log.every((r) => JSON.stringify(r.body) === JSON.stringify({ token: TOKEN }))).toBe(true)
})

test('the setup page without a token explains what is missing', async () => {
  window.history.replaceState(null, '', '/setup')
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()
  expect(container.textContent).toMatch(/needs the whole setup link/)
  expect(button(container, 'Create a passkey')).toBeUndefined()
})

test('a setup link opened in a signed-in browser says to sign out first, and goes on with the link after a confirmed sign-out', async () => {
  window.history.replaceState(null, '', `/setup#${TOKEN}`)
  let answers = 0
  const log = fakeApi({
    [START]: () => (++answers === 1 ? { status: 409, body: { error: 'signed in', code: 'signed_in' } } : { body: { ticket: TICKET } }),
  })
  auth.registerWithTicket.mockResolvedValue({ ok: true })
  auth.signOut.mockResolvedValueOnce({ ok: false, message: 'sign-out failed' }).mockResolvedValueOnce({ ok: true })
  const { container } = render(<Setup onSignedIn={() => {}} />)
  await flush()
  await click(button(container, 'Create a passkey'))
  expect(auth.registerWithTicket).not.toHaveBeenCalled()
  expect(container.textContent).toMatch(/This browser is signed in/)
  expect(container.textContent).toMatch(/sign out first, then open the link again/)
  expect(container.textContent).not.toMatch(/This setup link does not work/)

  // A sign-out the server did not confirm keeps the page where it is.
  await click(button(container, 'Sign out'))
  expect(container.textContent).toMatch(/Sign-out failed: sign-out failed/)
  expect(button(container, 'Create a passkey')).toBeUndefined()

  // A confirmed one goes on with the same link.
  await click(button(container, 'Sign out'))
  await click(button(container, 'Create a passkey'))
  expect(auth.registerWithTicket).toHaveBeenCalledExactlyOnceWith(TICKET)
  expect(log.filter((r) => r.path === '/api/auth/setup/start')).toHaveLength(2)
  expect(log.every((r) => JSON.stringify(r.body) === JSON.stringify({ token: TOKEN }))).toBe(true)
})

// ---- Settings ---------------------------------------------------------------

const push = {
  state: { kind: 'unsupported', hint: 'No notifications in this test.' },
  busy: false,
  message: null,
  turnOn: async () => {},
  turnOff: async () => {},
  test: async () => {},
} as unknown as ReturnType<typeof usePush>

test('settings shows the signed-out screen only after the server confirmed the sign-out', async () => {
  window.history.replaceState(null, '', '/settings')
  const signedOut = vi.fn()
  auth.signOut.mockResolvedValueOnce({ ok: false, message: 'sign-out failed' }).mockResolvedValueOnce({ ok: true })
  const { container } = render(signedIn(<Settings push={push} />, { signedOut }))

  await click(button(container, 'Sign out'))
  expect(signedOut).not.toHaveBeenCalled()
  expect(window.location.pathname).toBe('/settings')
  expect(container.textContent).toMatch(/Sign-out failed: sign-out failed You are still signed in/)

  await click(button(container, 'Sign out'))
  expect(signedOut).toHaveBeenCalledOnce()
  expect(window.location.pathname).toBe('/')
})

test('settings adds a backup passkey through the wrapper and reloads who is signed in', async () => {
  const reloadMe = vi.fn()
  auth.addPasskey.mockResolvedValue({ ok: true })
  const { container } = render(signedIn(<Settings push={push} />, { reloadMe }))
  await click(button(container, 'Add a backup passkey'))
  expect(auth.addPasskey).toHaveBeenCalledExactlyOnceWith()
  expect(container.textContent).toContain('The passkey is added.')
  expect(reloadMe).toHaveBeenCalledOnce()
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
    auth: 'oauth',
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
