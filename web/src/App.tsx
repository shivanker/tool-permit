import { useCallback, useEffect, useState } from 'react'
import { api, ApiError, followChanges, type ToolRequest } from './api'
import { GatewayConfigBanner } from './GatewayConfig'
import { useGatewayConfigProblems } from './gatewayConfig'
import { History } from './History'
import { Login } from './Login'
import { NotificationsBanner, NotificationsSettings } from './Notifications'
import { SignInAnotherDevice } from './SignInAnotherDevice'
import { usePush } from './push'
import { RequestCard } from './RequestCard'
import { RequestPage } from './RequestPage'
import { linkTo, navigate, parseRoute, usePath } from './router'

type Session = 'checking' | 'signed-out' | 'signed-in'

export default function App() {
  const [session, setSession] = useState<Session>('checking')
  useEffect(() => {
    api
      .session()
      .then(() => setSession('signed-in'))
      .catch(() => setSession('signed-out'))
  }, [])
  const signedOut = useCallback(() => setSession('signed-out'), [])

  if (session === 'checking') {
    return (
      <main>
        <p className="note">Loading…</p>
      </main>
    )
  }
  if (session === 'signed-out') {
    return <Login onSignedIn={() => setSession('signed-in')} />
  }
  return <SignedIn onSignedOut={signedOut} />
}

/** The current time, updated often enough for "3 min ago" labels. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [])
  return now
}

function SignedIn({ onSignedOut }: { onSignedOut: () => void }) {
  const route = parseRoute(usePath())
  const now = useNow()
  const push = usePush()
  const gatewayConfigProblems = useGatewayConfigProblems()
  const [pending, setPending] = useState<ToolRequest[]>([])
  const [recent, setRecent] = useState<ToolRequest[]>([])
  const [loaded, setLoaded] = useState(false)
  const [offline, setOffline] = useState(false)
  // Changes on each reload, so the request page loads again too.
  const [version, setVersion] = useState(0)

  const load = useCallback(() => {
    setVersion((v) => v + 1)
    Promise.all([api.pending(), api.recent()])
      .then(([pending, recent]) => {
        setPending(pending)
        setRecent(recent)
        setLoaded(true)
        setOffline(false)
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) onSignedOut()
        else setOffline(true)
      })
  }, [onSignedOut])

  // The stream calls `load` when it opens, so this also does the first load.
  useEffect(() => followChanges(load, () => setOffline(true)), [load])

  useEffect(() => {
    document.title = pending.length > 0 ? `(${pending.length}) tool-permit` : 'tool-permit'
  }, [pending.length])

  async function signOut() {
    await api.logout().catch(() => undefined)
    navigate('/')
    onSignedOut()
  }

  let page
  switch (route.page) {
    case 'pending':
      page = (
        <>
          <NotificationsBanner push={push} />
          <h2 className="sec">
            <span>Waiting for you</span>
            <span>oldest first</span>
          </h2>
          {!loaded ? (
            <p className="note">Loading…</p>
          ) : pending.length === 0 ? (
            <p className="empty">Nothing is waiting. New requests appear here.</p>
          ) : (
            pending.map((request) => (
              <RequestCard key={request.id} request={request} now={now} onChange={load} />
            ))
          )}
          <p className="note">
            Agents write the arguments. Check what each call does before you approve it.
          </p>
          <h2 className="sec">
            <span>Recent</span>
            <a {...linkTo('/history')}>History →</a>
          </h2>
          <History
            requests={recent.filter((request) => request.status !== 'pending').slice(0, 5)}
            now={now}
            empty="No decisions yet."
          />
        </>
      )
      break
    case 'history':
      page = (
        <>
          <h2 className="sec">
            <span>History</span>
            <span>newest first</span>
          </h2>
          <History requests={recent} now={now} />
        </>
      )
      break
    case 'request':
      page = <RequestPage id={route.id} now={now} version={version} onChange={load} />
      break
    case 'not-found':
      page = <p className="empty">No such page.</p>
      break
  }

  return (
    <main>
      <nav className="top">
        <a className="brand" {...linkTo('/')}>
          <span className="dot" />
          tool-permit
        </a>
        <div className="tabs">
          <a className={`tab ${route.page === 'pending' ? 'on' : ''}`} {...linkTo('/')}>
            Pending
            {pending.length > 0 ? <span className="count">{pending.length}</span> : null}
          </a>
          <a className={`tab ${route.page === 'history' ? 'on' : ''}`} {...linkTo('/history')}>
            History
          </a>
        </div>
      </nav>
      {offline ? <p className="offline">Cannot reach tool-permit. Retrying…</p> : null}
      <GatewayConfigBanner problems={gatewayConfigProblems} />
      {page}
      <footer className="foot">
        <NotificationsSettings push={push} />
        <SignInAnotherDevice />
        <button className="btn quiet" onClick={() => void signOut()}>
          Sign out
        </button>
      </footer>
    </main>
  )
}
