import { useState } from 'react'
import { signInWithPasskey } from './auth'

/** Sign-in: passkeys only. The first passkey comes from a setup link. */
export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function signIn() {
    setBusy(true)
    setError(null)
    const result = await signInWithPasskey()
    setBusy(false)
    if (result.ok) onSignedIn()
    else setError(result.cancelled ? 'Sign-in was cancelled.' : result.message)
  }

  return (
    <main className="login">
      <h1 className="brand">
        <span className="dot" />
        tool-permit
      </h1>
      <div className="actions">
        <button className="btn approve" type="button" disabled={busy} onClick={() => void signIn()}>
          Sign in with a passkey
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}
      <p className="note">
        No passkey yet? Open the setup link that <code>setup-link</code> prints on the server.
      </p>
    </main>
  )
}
