// The shell: decides between the setup page, the sign-in page and the
// signed-in app, and draws the navigation.

import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { Agents } from './Agents'
import { ApiError, api, type CallSummary, type Me } from './api'
import { History, Queue } from './CallList'
import { CallView } from './CallView'
import { Connections } from './Connections'
import { Login } from './Login'
import { NotificationsBanner } from './Notifications'
import { OAuthCallback } from './OAuthCallback'
import { usePush } from './push'
import { linkTo, navigate, parseRoute, type Route, usePath } from './router'
import { type Session, SessionContext, useFailure, useNow, usePolling, useSession } from './session'
import { Settings } from './Settings'
import { Setup } from './Setup'

type State = { kind: 'checking' } | { kind: 'signed-out' } | { kind: 'signed-in'; me: Me } | { kind: 'offline' }

export default function App() {
  const route = parseRoute(usePath())
  const [state, setState] = useState<State>({ kind: 'checking' })

  const loadMe = useCallback(() => {
    api
      .me()
      .then((me) => setState({ kind: 'signed-in', me }))
      .catch((e: unknown) =>
        // Only a 401 means signed out. Anything else (the server is down) must
        // not look like a sign-out, or the owner would try to sign in again.
        setState(e instanceof ApiError && e.status === 401 ? { kind: 'signed-out' } : { kind: 'offline' }),
      )
  }, [])

  // The setup page works without a session, so it does not wait for /api/me.
  const onSetup = route.page === 'setup'
  useEffect(() => {
    if (!onSetup) loadMe()
  }, [loadMe, onSetup])

  const signedOut = useCallback(() => setState({ kind: 'signed-out' }), [])

  if (onSetup) {
    return (
      // Leaving /setup runs the effect above, which loads /api/me.
      <Setup onSignedIn={() => navigate('/', { replace: true })} />
    )
  }
  switch (state.kind) {
    case 'checking':
      return (
        <main>
          <p className="note">Loading…</p>
        </main>
      )
    case 'offline':
      return (
        <main>
          <p className="offline">Cannot reach tool-permit.</p>
          <button className="btn" type="button" onClick={loadMe}>
            Try again
          </button>
        </main>
      )
    case 'signed-out':
      return (
        <Login
          onSignedIn={() => {
            if (route.page === 'login') navigate('/', { replace: true })
            loadMe()
          }}
        />
      )
    case 'signed-in':
      return <SignedIn me={state.me} route={route} reloadMe={loadMe} signedOut={signedOut} />
  }
}

const OPEN_REFRESH_MS = 5_000

function SignedIn({
  me,
  route,
  reloadMe,
  signedOut,
}: {
  me: Me
  route: Route
  reloadMe: () => void
  signedOut: () => void
}) {
  const session = useMemo<Session>(() => ({ me, reloadMe, signedOut }), [me, reloadMe, signedOut])
  return (
    <SessionContext.Provider value={session}>
      <Shell route={route} />
    </SessionContext.Provider>
  )
}

function Shell({ route }: { route: Route }) {
  const { me } = useSession()
  const failure = useFailure()
  const now = useNow()
  const push = usePush(me.vapidPublicKey)
  const [open, setOpen] = useState<CallSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [offline, setOffline] = useState(false)

  // The open calls feed the queue and the count in the tab, on every page.
  const loadOpen = useCallback(() => {
    api
      .openCalls()
      .then((page) => {
        setOpen(page.calls)
        setLoaded(true)
        setOffline(false)
      })
      .catch((e: unknown) => {
        failure(e)
        if (!(e instanceof ApiError)) setOffline(true)
      })
  }, [failure])

  useEffect(loadOpen, [loadOpen])
  usePolling(loadOpen, OPEN_REFRESH_MS)

  useEffect(() => {
    document.title = open.length > 0 ? `(${open.length}) tool-permit` : 'tool-permit'
  }, [open.length])

  let page
  switch (route.page) {
    case 'queue':
    case 'login':
      page = (
        <>
          <NotificationsBanner push={push} />
          <Queue calls={open} loaded={loaded} now={now} />
        </>
      )
      break
    case 'call':
      page = <CallView key={route.id} id={route.id} now={now} onChange={loadOpen} />
      break
    case 'history':
      page = <History now={now} />
      break
    case 'agents':
      page = <Agents />
      break
    case 'connections':
      page = <Connections />
      break
    case 'settings':
      page = <Settings push={push} />
      break
    case 'oauth-callback':
      page = <OAuthCallback />
      break
    case 'setup':
    case 'not-found':
      page = <p className="empty">No such page.</p>
      break
  }

  const tab = (path: string, label: string, on: boolean, extra?: ReactNode) => (
    <a className={`tab ${on ? 'on' : ''}`} {...linkTo(path)}>
      {label}
      {extra}
    </a>
  )

  return (
    <main>
      <nav className="top">
        <a className="brand" {...linkTo('/')}>
          <span className="dot" />
          tool-permit
        </a>
        <div className="tabs">
          {tab(
            '/',
            'Queue',
            route.page === 'queue' || route.page === 'call',
            open.length > 0 ? <span className="count">{open.length}</span> : null,
          )}
          {tab('/history', 'History', route.page === 'history')}
          {tab('/agents', 'Agents', route.page === 'agents')}
          {tab('/connections', 'Connections', route.page === 'connections' || route.page === 'oauth-callback')}
          {tab('/settings', 'Settings', route.page === 'settings')}
        </div>
      </nav>
      {offline ? <p className="offline">Cannot reach tool-permit. Retrying…</p> : null}
      {page}
    </main>
  )
}
