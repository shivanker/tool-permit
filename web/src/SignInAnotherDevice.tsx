import { useState } from 'react'
import { api } from './api'

/** Shows a one-time code to sign in on another device, such as a phone. */
export function SignInAnotherDevice() {
  const [code, setCode] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function create() {
    setError(null)
    try {
      setCode((await api.signInCode()).code)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  if (code) {
    return (
      <div className="settings">
        <p>
          Sign-in code: <code className="code">{code}</code>
        </p>
        <p className="note">
          Enter it on the sign-in page of the other device. It works once, for 10 minutes.
        </p>
        <button className="btn quiet" onClick={() => setCode(null)}>
          Done
        </button>
      </div>
    )
  }
  return (
    <>
      <button className="btn quiet" onClick={() => void create()}>
        Sign in another device
      </button>
      {error ? <p className="error">{error}</p> : null}
    </>
  )
}
