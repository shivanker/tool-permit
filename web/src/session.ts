// What every signed-in page needs: who is signed in, and what to do when a
// request answers 401 (the session ended, for example on another device).

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { ApiError, errorText, type Me } from './api'

export interface Session {
  me: Me
  /** Loads /api/me again, for example after a passkey was added. */
  reloadMe: () => void
  /** Shows the sign-in page. */
  signedOut: () => void
}

export const SessionContext = createContext<Session | null>(null)

export function useSession(): Session {
  const session = useContext(SessionContext)
  if (!session) throw new Error('useSession outside a signed-in page')
  return session
}

/**
 * Returns a function that turns a failed request into a message for the
 * owner. A 401 signs out instead, because nothing on the page can work.
 */
export function useFailure(): (error: unknown) => string {
  const { signedOut } = useSession()
  return useCallback(
    (error: unknown) => {
      if (error instanceof ApiError && error.status === 401) signedOut()
      return errorText(error)
    },
    [signedOut],
  )
}

/**
 * Calls `tick` every `ms` while the page is visible and `enabled` is true,
 * and once at once when the page becomes visible again. A phone that has the
 * app in the background does not poll the server; when the owner comes back
 * the page is fresh straight away.
 */
export function usePolling(tick: () => void, ms: number, enabled = true) {
  // The latest `tick`, so a new function each render does not restart the timer.
  const latest = useRef(tick)
  useEffect(() => {
    latest.current = tick
  })
  useEffect(() => {
    if (!enabled) return
    let timer: number | undefined
    const start = () => {
      window.clearInterval(timer)
      timer = window.setInterval(() => latest.current(), ms)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        latest.current()
        start()
      } else {
        window.clearInterval(timer)
      }
    }
    if (document.visibilityState === 'visible') start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [ms, enabled])
}

/** The current time, updated often enough for "3 min ago" labels. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [])
  return now
}
