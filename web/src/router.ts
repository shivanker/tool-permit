// A minimal router: three pages, with paths that notifications can open.

import { type MouseEvent, useSyncExternalStore } from 'react'

export type Route =
  | { page: 'pending' }
  | { page: 'history' }
  | { page: 'request'; id: number }
  | { page: 'not-found' }

export function parseRoute(path: string): Route {
  if (path === '/' || path === '') return { page: 'pending' }
  if (path === '/history') return { page: 'history' }
  const match = /^\/requests\/(\d+)$/.exec(path)
  if (match) return { page: 'request', id: Number(match[1]) }
  return { page: 'not-found' }
}

const NAVIGATE = 'tool-permit:navigate'

export function navigate(path: string) {
  if (path !== window.location.pathname) {
    window.history.pushState(null, '', path)
    window.dispatchEvent(new Event(NAVIGATE))
  }
  window.scrollTo(0, 0)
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
