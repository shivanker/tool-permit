// The setup link: <app>/setup#<token>, printed by `cli.ts setup-link`. The
// token is in the fragment, which the browser never sends to the server
// when it loads the page. This page reads it once, removes it from the
// address bar and keeps it only in memory. On "Create a passkey" it sends
// the token, in a POST body, to /api/auth/setup/start, which answers a
// ticket that works for 5 minutes in this browser; the ticket, not the
// token, goes to the passkey registration as `context`. The token is never
// stored or logged.

import { useEffect, useRef, useState } from 'react'
import { ApiError, api } from './api'
import { addPasskey, type AuthResult, registerWithTicket, signOut } from './auth'
import { clearAddress } from './router'

type Step =
  | { kind: 'reading' }
  | { kind: 'no-token' }
  | { kind: 'ready'; message: string | null }
  | { kind: 'link-failed'; detail: string }
  | { kind: 'signed-in'; message: string | null }
  | { kind: 'backup'; message: string | null }
  | { kind: 'backup-done' }

/** The token from the fragment, or null. The caller clears the address. */
function tokenFromFragment(hash: string): string | null {
  const token = hash.replace(/^#/, '')
  return token === '' ? null : token
}

function registrationMessage(result: Exclude<AuthResult, { ok: true }>): string | null {
  if (result.cancelled) return 'The passkey was not created. Try again when you are ready.'
  if (result.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') {
    return 'This device already has a passkey for tool-permit. Use another device or password manager.'
  }
  return null
}

export function Setup({ onSignedIn }: { onSignedIn: () => void }) {
  const token = useRef<string | null>(null)
  const [step, setStep] = useState<Step>({ kind: 'reading' })
  const [busy, setBusy] = useState(false)

  // React runs effects twice in development (StrictMode), with the same
  // state; the ref makes sure the fragment is read, and removed, once.
  const read = useRef(false)
  useEffect(() => {
    if (read.current) return
    read.current = true
    token.current = tokenFromFragment(window.location.hash)
    clearAddress()
    setStep(token.current === null ? { kind: 'no-token' } : { kind: 'ready', message: null })
  }, [])

  async function register() {
    if (token.current === null) return
    setBusy(true)
    // A new ticket for every try: a cancelled prompt leaves the token
    // unused, and the ticket may have run out meanwhile.
    let ticket: string
    try {
      ticket = (await api.startSetup(token.current)).ticket
    } catch (e) {
      setBusy(false)
      if (e instanceof ApiError && e.status === 409 && e.code === 'signed_in') {
        // This browser is signed in. The server will not let a link work
        // here: the passkey would go to whoever is signed in, not to the
        // link's profile. The token was not used, so keep it.
        setStep({ kind: 'signed-in', message: null })
      } else if (e instanceof ApiError && e.status === 401) {
        // The server refused the token: used, expired or wrong.
        token.current = null
        setStep({ kind: 'link-failed', detail: e.message })
      } else {
        // Offline, rate limited, or a server error: the token may still be good.
        setStep({ kind: 'ready', message: 'Could not reach the server. Try again in a minute.' })
      }
      return
    }
    const result = await registerWithTicket(ticket)
    setBusy(false)
    if (result.ok) {
      // Used: the server has marked it, and this page lets go of it too.
      token.current = null
      setStep({ kind: 'backup', message: null })
      return
    }
    const message = registrationMessage(result)
    if (message !== null) {
      // The token was not used, so the owner can try again with it.
      setStep({ kind: 'ready', message })
    } else {
      token.current = null
      setStep({ kind: 'link-failed', detail: result.message })
    }
  }

  // Signs out here, so the owner can go on with the link without opening it
  // again. Only a sign-out the server confirmed counts.
  async function leaveSession() {
    setBusy(true)
    const result = await signOut()
    setBusy(false)
    if (result.ok) setStep({ kind: 'ready', message: null })
    else setStep({ kind: 'signed-in', message: `Sign-out failed: ${result.message} Try again.` })
  }

  async function backup() {
    setBusy(true)
    const result = await addPasskey()
    setBusy(false)
    if (result.ok) setStep({ kind: 'backup-done' })
    else setStep({ kind: 'backup', message: registrationMessage(result) ?? result.message })
  }

  return (
    <main className="login">
      <h1 className="brand">
        <span className="dot" />
        tool-permit
      </h1>
      {step.kind === 'reading' ? <p className="note">Loading…</p> : null}
      {step.kind === 'no-token' ? (
        <p className="error">
          This page needs the whole setup link, including the part after #. Open the link that{' '}
          <code>setup-link</code> printed, or make a new one.
        </p>
      ) : null}
      {step.kind === 'ready' ? (
        <>
          <p>Create a passkey for this device. You will sign in with it from now on.</p>
          <button className="btn approve" type="button" disabled={busy} onClick={() => void register()}>
            Create a passkey
          </button>
          {step.message ? <p className="error">{step.message}</p> : null}
        </>
      ) : null}
      {step.kind === 'link-failed' ? (
        <>
          <p className="error">
            This setup link does not work. It may have been used already, be more than 24 hours
            old, or be incomplete. Make a new one with <code>setup-link</code>.
          </p>
          <p className="note">The server said: {step.detail}</p>
        </>
      ) : null}
      {step.kind === 'signed-in' ? (
        <>
          <p className="error">
            This browser is signed in to tool-permit. A setup link works only when signed out: sign
            out first, then open the link again.
          </p>
          <div className="actions">
            <button className="btn approve" type="button" disabled={busy} onClick={() => void leaveSession()}>
              Sign out
            </button>
          </div>
          {step.message ? <p className="error">{step.message}</p> : null}
        </>
      ) : null}
      {step.kind === 'backup' ? (
        <>
          <p className="notice">Your passkey is ready and you are signed in.</p>
          <p>
            Add a backup passkey now, on another device or in a password manager, so that losing
            this one does not lock you out.
          </p>
          <div className="actions">
            <button className="btn approve" type="button" disabled={busy} onClick={() => void backup()}>
              Add a backup passkey
            </button>
            <button className="btn quiet" type="button" disabled={busy} onClick={onSignedIn}>
              Not now
            </button>
          </div>
          {step.message ? <p className="error">{step.message}</p> : null}
        </>
      ) : null}
      {step.kind === 'backup-done' ? (
        <>
          <p className="notice">The backup passkey is added.</p>
          <button className="btn approve" type="button" onClick={onSignedIn}>
            Continue
          </button>
        </>
      ) : null}
    </main>
  )
}
