import { useState } from 'react'
import { api } from './api'

export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit() {
    setBusy(true)
    setError(null)
    try {
      await api.login(token)
      onSignedIn()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="login">
      <h1 className="brand">
        <span className="dot" />
        tool-permit
      </h1>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <label htmlFor="token">Owner token</label>
        <input
          id="token"
          type="password"
          autoComplete="current-password"
          value={token}
          onChange={(event) => setToken(event.target.value)}
          autoFocus
          required
        />
        <button className="btn approve" type="submit" disabled={busy || token === ''}>
          Sign in
        </button>
        {error ? <p className="error">{error}</p> : null}
      </form>
      <p className="note">
        The token is the value of <code>TOOL_PERMIT_OWNER_TOKEN</code> on the server.
      </p>
    </main>
  )
}
