// Tests of src/auth.ts itself: what it sends to Better Auth's client and how
// it reads the answers. The page tests replace this module as a whole, so
// they cannot see a wrong option here; these tests replace the client
// library instead.
import { beforeEach, expect, test, vi } from 'vitest'

const client = vi.hoisted(() => ({
  signIn: { passkey: vi.fn() },
  passkey: { addPasskey: vi.fn() },
  signOut: vi.fn(),
}))
vi.mock('better-auth/client', () => ({ createAuthClient: () => client }))
vi.mock('@better-auth/passkey/client', () => ({ passkeyClient: () => ({}) }))

const { addPasskey, registerWithTicket } = await import('../src/auth.ts')

beforeEach(() => {
  client.signIn.passkey.mockReset()
  client.passkey.addPasskey.mockReset()
  client.signOut.mockReset()
})

const TICKET = 'T'.repeat(43)

test('adding a backup passkey asks for a session, as the server requires', async () => {
  client.passkey.addPasskey.mockResolvedValue({ data: {}, error: null })
  expect(await addPasskey()).toEqual({ ok: true })
  expect(client.passkey.addPasskey).toHaveBeenCalledExactlyOnceWith({ createSession: true })
})

test('registering with a ticket sends the ticket as context and asks for a session', async () => {
  client.passkey.addPasskey.mockResolvedValue({ data: {}, error: null })
  expect(await registerWithTicket(TICKET)).toEqual({ ok: true })
  expect(client.passkey.addPasskey).toHaveBeenCalledExactlyOnceWith({ context: TICKET, createSession: true })
})

test('a refused registration is reported with its code', async () => {
  client.passkey.addPasskey.mockResolvedValue({ data: null, error: { status: 401, code: 'UNAUTHORIZED', message: 'not allowed' } })
  expect(await addPasskey()).toEqual({ ok: false, cancelled: false, code: 'UNAUTHORIZED', message: 'not allowed' })
})
