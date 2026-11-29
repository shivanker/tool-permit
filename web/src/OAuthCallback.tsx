// Google sends the browser here after the sign-in, with `code` and `state`
// in the query. The session cookie is SameSite=Strict, so it was not sent on
// that navigation from Google; this page sends the query to the server in a
// same-site request instead, where the cookie goes along.

import { useEffect, useRef, useState } from 'react'
import { ApiError, api } from './api'
import { clearAddress, linkTo, navigate } from './router'
import { useFailure } from './session'

const MESSAGES: Record<string, string> = {
  other_account:
    'That is a different Google account than this connection uses. Nothing was changed. Sign in with the same account, or create a new connection.',
}

type State = { kind: 'working' } | { kind: 'done' } | { kind: 'error'; message: string }

export function OAuthCallback() {
  const failure = useFailure()
  // Read once, at the first render, before the effect removes it.
  const [query] = useState(() => window.location.search.replace(/^\?/, ''))
  const [state, setState] = useState<State>(() =>
    query === ''
      ? { kind: 'error', message: 'Google sent nothing back. Start again from Connections.' }
      : { kind: 'working' },
  )
  // React runs effects twice in development (StrictMode); the ref makes sure
  // the query is posted once.
  const started = useRef(false)

  useEffect(() => {
    // The code is single-use, but it does not belong in the address bar or the history.
    clearAddress()
    if (started.current || query === '') return
    started.current = true
    api
      .finishOAuth(query)
      .then(() => {
        setState({ kind: 'done' })
        window.setTimeout(() => navigate('/connections', { replace: true }), 1500)
      })
      .catch((e: unknown) => {
        const code = e instanceof ApiError ? e.code : undefined
        setState({ kind: 'error', message: (code && MESSAGES[code]) || failure(e) })
      })
  }, [failure, query])

  return (
    <section>
      <h2 className="sec">
        <span>Google sign-in</span>
      </h2>
      {state.kind === 'working' ? <p className="note">Finishing the sign-in…</p> : null}
      {state.kind === 'done' ? <p className="notice">Connected. Going to Connections…</p> : null}
      {state.kind === 'error' ? <p className="error">{state.message}</p> : null}
      <p>
        <a {...linkTo('/connections')}>Connections →</a>
      </p>
    </section>
  )
}
