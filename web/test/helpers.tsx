// Shared helpers of the component tests: rendering in jsdom, a fake `fetch`
// that records every request, and sample data in the shapes of the API.
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, vi } from 'vitest'
import type { CallDetail, Connection, Me } from '../src/api.ts'
import { type Session, SessionContext } from '../src/session.ts'

// Tells React that the tests wrap their updates in `act`.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const unmounts: (() => void)[] = []

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

export function render(element: ReactElement): { container: HTMLElement; unmount: () => void } {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => root.render(element))
  let mounted = true
  const unmount = () => {
    if (mounted) act(() => root.unmount())
    mounted = false
  }
  unmounts.push(unmount)
  return { container, unmount }
}

/** Lets pending promises (fetch answers, state updates) settle. */
export async function flush() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

export async function click(element: Element | null | undefined) {
  if (!element) throw new Error('nothing to click')
  await act(async () => {
    ;(element as HTMLElement).click()
  })
  await flush()
}

/** Types into an input or textarea the way React notices. */
export async function type(element: Element | null, text: string) {
  if (!element) throw new Error('nothing to type into')
  const input = element as HTMLInputElement | HTMLTextAreaElement
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!
  await act(async () => {
    setter.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** Chooses an option of a select the way React notices. */
export async function choose(element: Element | null, value: string) {
  if (!element) throw new Error('nothing to choose from')
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(element, value)
    element.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

export function button(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
}

export function buttons(container: HTMLElement): string[] {
  return [...container.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '')
}

export interface Recorded {
  method: string
  path: string
  body: unknown
  contentType: string | null
}

type Answer = { status?: number; body?: unknown }
type Handler = (request: Recorded) => Answer | undefined

/**
 * Replaces `fetch`. `routes` maps "METHOD /path" (with the query) to an
 * answer, or to a function of the request. Requests are recorded in order.
 */
export function fakeApi(routes: Record<string, Answer | Handler>): Recorded[] {
  const log: Recorded[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      const headers = new Headers(init.headers)
      const request: Recorded = {
        method,
        path: input,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
        contentType: headers.get('Content-Type'),
      }
      log.push(request)
      const route = routes[`${method} ${input}`]
      const answer = typeof route === 'function' ? route(request) : route
      if (!answer) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
      return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
        status: answer.status ?? 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }),
  )
  return log
}

export const me: Me = {
  profile: 'sam',
  displayName: 'Sam',
  passkeys: 2,
  vapidPublicKey: null,
  mcpOrigin: 'https://mcp.permit.example',
}

/** Wraps a page in a signed-in session. */
export function signedIn(element: ReactElement, session: Partial<Session> = {}): ReactElement {
  const value: Session = { me, reloadMe: () => {}, signedOut: () => {}, ...session }
  return <SessionContext.Provider value={value}>{element}</SessionContext.Provider>
}

const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString()

export function sampleCall(more: Partial<CallDetail> = {}): CallDetail {
  return {
    id: '0b6f1c1e-0000-4000-8000-000000000001',
    agent: 'laptop-claude',
    connection: 'gmail',
    account: 'sam@example.com',
    tool: 'send_message',
    card: 'mail',
    request: null,
    httpStatus: null,
    status: 'pending',
    decidedBy: null,
    decidedAt: null,
    denyReason: null,
    error: null,
    createdAt: minutes(-3),
    expiresAt: minutes(17),
    finishedAt: null,
    agentWaiting: true,
    bindingHash: 'a'.repeat(64),
    arguments: {
      to: ['alex@example.org'],
      cc: ['kim@example.org'],
      bcc: ['audit@example.org'],
      subject: 'Lunch on Friday',
      body: 'Hi Alex,\n\nLunch on Friday at noon?\n\nSam',
    },
    confirmation: null,
    result: null,
    resultExpired: false,
    ...more,
  }
}

/** A call of the tool `request`. `request` changes parts of what it sends. */
export function sampleRequest(more: Partial<CallDetail> = {}, request: Record<string, unknown> = {}): CallDetail {
  const sent = {
    method: 'POST',
    host: 'api.github.com',
    path: '/repos/o/r/issues',
    query: '',
    headers: { 'content-type': 'application/json' },
    body: '{"title":"Broken build"}',
    ...request,
  }
  return sampleCall({
    agent: 'group-bot',
    connection: 'github',
    account: 'bot, o/r only',
    tool: 'request',
    card: 'request',
    request: { method: sent.method, host: sent.host, path: sent.path },
    arguments: sent,
    ...more,
  })
}

/** A connection of the kind `github` with a stored key. */
export function githubConnection(more: Partial<Connection> = {}): Connection {
  return {
    id: 'k1',
    name: 'code',
    kind: 'github',
    auth: 'key',
    url: 'https://api.github.com',
    status: 'connected',
    account: 'bot, o/r only',
    tools: [{ name: 'request', exposedAs: 'code__request', action: 'ask' }],
    toolChanges: [],
    createdAt: new Date().toISOString(),
    ...more,
  }
}
