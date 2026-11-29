// Owner login, with Better Auth's client and its passkey plugin. The server
// mounts Better Auth at /api/auth and lets through only the passkey routes,
// get-session and sign-out (see "Owner login" in docs/design.md).
//
// This file is the only one that talks to Better Auth, so the pages see four
// small functions. The page tests replace this module; test/auth.test.tsx
// tests it on its own, with a fake of the client library, to check what it
// sends to the library and how it reads the answers.

import { passkeyClient } from '@better-auth/passkey/client'
import { createAuthClient } from 'better-auth/client'

// The vanilla client (not better-auth/react): the app never subscribes to
// Better Auth's session store, so the client does not poll get-session or
// listen for focus. Who is signed in comes from GET /api/me. Same origin:
// the base URL is this page's origin plus /api/auth.
const client = createAuthClient({
  baseURL: `${window.location.origin}/api/auth`,
  plugins: [passkeyClient()],
})

/** The outcome of a passkey ceremony, without Better Auth's types. */
export type AuthResult = { ok: true } | { ok: false; cancelled: boolean; code: string | null; message: string }

// The codes for "the person closed the passkey prompt". WebAuthn reports a
// cancel as an aborted ceremony (registration) or as AUTH_CANCELLED (sign-in).
const CANCELLED = new Set(['ERROR_CEREMONY_ABORTED', 'AUTH_CANCELLED', 'REGISTRATION_CANCELLED'])

function outcome(result: { error?: { code?: string; message?: string; status?: number } | null }): AuthResult {
  const error = result.error
  if (!error) return { ok: true }
  const code = typeof error.code === 'string' ? error.code : null
  return {
    ok: false,
    cancelled: code !== null && CANCELLED.has(code),
    code,
    message: error.message ?? 'The passkey did not work.',
  }
}

function failed(e: unknown): AuthResult {
  return { ok: false, cancelled: false, code: null, message: e instanceof Error ? e.message : String(e) }
}

export async function signInWithPasskey(): Promise<AuthResult> {
  try {
    return outcome(await client.signIn.passkey())
  } catch (e) {
    return failed(e)
  }
}

/**
 * Registers the first passkey with a setup ticket (from api.startSetup),
 * without a session. Never the setup token itself: the passkey plugin puts
 * `context` in a URL and stores it on the server. The server checks the
 * ticket in `resolveUser` and again when it stores the passkey, and
 * `createSession` signs this browser in.
 */
export async function registerWithTicket(ticket: string): Promise<AuthResult> {
  try {
    return outcome(await client.passkey.addPasskey({ context: ticket, createSession: true }))
  } catch (e) {
    return failed(e)
  }
}

/**
 * Adds another passkey while signed in. The server wants a fresh session for
 * this, and `createSession: true`: it runs its checks in the transaction
 * that Better Auth opens only then, and refuses a registration without it.
 * The new session replaces the one this browser had.
 */
export async function addPasskey(): Promise<AuthResult> {
  try {
    return outcome(await client.passkey.addPasskey({ createSession: true }))
  } catch (e) {
    return failed(e)
  }
}

/** The outcome of a sign-out. `ok` only when the server said the session ended. */
export type SignOutResult = { ok: true } | { ok: false; message: string }

/**
 * Signs out. The server answers 500 when it could not end the session; the
 * client library reports that as `error`, and a request that never reached
 * the server as a rejection. Either way the session may still be valid (a
 * reload would sign the owner back in), so this says it failed and the page
 * stays signed in.
 */
export async function signOut(): Promise<SignOutResult> {
  try {
    const result = await client.signOut()
    if (!result.error) return { ok: true }
    const message = typeof result.error.message === 'string' && result.error.message !== '' ? result.error.message : null
    return { ok: false, message: message ?? `The server answered ${result.error.status}.` }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) }
  }
}
