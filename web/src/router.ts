// A minimal router over the History API. The server sends index.html for
// every page path, so a notification or Google's redirect can open any of
// these directly. No library: the app has a handful of fixed pages.

import { type MouseEvent, useSyncExternalStore } from 'react'

export type Route =
  | { page: 'queue' }
  | { page: 'call'; id: string }
  | { page: 'history' }
  | { page: 'agents' }
  | { page: 'connections' }
  | { page: 'settings' }
  | { page: 'login' }
  | { page: 'setup' }
  | { page: 'oauth-callback' }
  | { page: 'not-found' }

export function parseRoute(path: string): Route {
  switch (path) {
    case '':
    case '/':
      return { page: 'queue' }
    case '/history':
      return { page: 'history' }
    case '/agents':
      return { page: 'agents' }
    case '/connections':
      return { page: 'connections' }
    case '/settings':
      return { page: 'settings' }
    case '/login':
      return { page: 'login' }
    case '/setup':
      return { page: 'setup' }
    case '/oauth/callback':
      return { page: 'oauth-callback' }
  }
  // Call ids are uuids; anything else in that place is not a call of ours.
  const match = /^\/calls\/([0-9a-fA-F-]{1,64})$/.exec(path)
  if (match) return { page: 'call', id: match[1] }
  return { page: 'not-found' }
}

const NAVIGATE = 'tool-permit:navigate'

export function navigate(path: string, { replace = false } = {}) {
  if (path !== window.location.pathname + window.location.search) {
    if (replace) window.history.replaceState(null, '', path)
    else window.history.pushState(null, '', path)
    window.dispatchEvent(new Event(NAVIGATE))
  }
  window.scrollTo?.(0, 0)
}

/**
 * Removes the query and the fragment from the address bar without a new
 * history entry, so a one-time token or code is not left in the address bar
 * or in the history.
 */
export function clearAddress() {
  window.history.replaceState(null, '', window.location.pathname)
}

function subscribe(onChange: () => void) {
  window.addEventListener('popstate', onChange)
  window.addEventListener(NAVIGATE, onChange)
  return () => {
    window.removeEventListener('popstate', onChange)
    window.removeEventListener(NAVIGATE, onChange)
  }
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, () => window.location.pathname)
}

/** Props for an `<a>` that navigates inside the app. */
export function linkTo(path: string) {
  return {
    href: path,
    onClick: (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return
      event.preventDefault()
      navigate(path)
    },
  }
}
