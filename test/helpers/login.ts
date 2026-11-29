// Helpers for tests that need a signed-in owner.
//
//   const { browser } = await enrol(app, db.pool, config, 'alice')
//   await browser.request('GET', '/api/me')          // carries the session cookie
//   const cookie = browser.cookieHeader()            // or pass the cookie yourself
//
// `Browser` is a minimal browser: it keeps cookies, sends the app's Host and
// Origin headers and a client IP of its own (the login's rate limits are per
// IP). `Authenticator` is a software passkey (nid-webauthn-emulator) that
// answers Better Auth's options in the JSON form that the web app's
// @simplewebauthn/browser would send.

import { randomInt } from 'node:crypto'
import type { Hono } from 'hono'
import { AuthenticatorEmulator, PasskeysCredentialsMemoryRepository, WebAuthnEmulator } from 'nid-webauthn-emulator'
import type { Config } from '../../src/config.ts'
import type { Queryable } from '../../src/db.ts'
import { createSetupToken } from '../../src/decide/setup.ts'

export interface RequestOptions {
  /** Sent as JSON. */
  body?: unknown
  query?: Record<string, string>
  headers?: Record<string, string>
  /** The Origin header of a POST. Defaults to the app's origin. */
  origin?: string
}

export class Browser {
  readonly app: Hono
  readonly appOrigin: string
  /** A made-up client address, sent as X-Forwarded-For. */
  readonly ip: string
  readonly cookies = new Map<string, string>()

  constructor(app: Hono, appOrigin: string) {
    this.app = app
    this.appOrigin = appOrigin
    this.ip = `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`
  }

  /** The Cookie header this browser sends, or '' with no cookies. */
  cookieHeader(): string {
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ')
  }

  /** The value of the session cookie, whatever its prefix. */
  sessionCookie(): string | undefined {
    for (const [name, value] of this.cookies) if (name.endsWith('.session_token')) return value
    return undefined
  }

  async request(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const url = new URL(path, this.appOrigin)
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value)
    const headers: Record<string, string> = {
      host: url.host,
      'x-forwarded-for': this.ip,
      ...(method === 'GET' ? {} : { origin: options.origin ?? this.appOrigin }),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(this.cookies.size > 0 ? { cookie: this.cookieHeader() } : {}),
      ...options.headers,
    }
    const response = await this.app.request(url.toString(), {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    })
    this.keepCookies(response)
    return response
  }

  private keepCookies(response: Response): void {
    for (const line of response.headers.getSetCookie()) {
      const [pair = '', ...attributes] = line.split(';').map((part) => part.trim())
      const equals = pair.indexOf('=')
      const name = pair.slice(0, equals)
      const value = pair.slice(equals + 1)
      const deleted = value === '' || attributes.some((attribute) => /^max-age=(0|-)/i.test(attribute))
      if (deleted) this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
  }
}

// The emulator's option types are the DOM's, which this project does not load.
type CreationOptionsJSON = Parameters<WebAuthnEmulator['createJSON']>[1]
type RequestOptionsJSON = Parameters<WebAuthnEmulator['getJSON']>[1]

/** A software passkey. Each one has its own store of credentials. */
export class Authenticator {
  /** Whether the next ceremony sets the user-verification flag. */
  userVerified = true
  readonly emulator: WebAuthnEmulator

  constructor() {
    // What the person at the authenticator does: always present; verified unless a test says not.
    const interaction = <User>(user: User) => ({ user, options: { uv: this.userVerified, up: true } })
    this.emulator = new WebAuthnEmulator(
      new AuthenticatorEmulator({
        credentialsRepository: new PasskeysCredentialsMemoryRepository(),
        userMakeCredentialInteraction: interaction,
        userGetAssertionInteraction: interaction,
      }),
    )
  }

  /** navigator.credentials.create, as @simplewebauthn/browser returns it (without clientExtensionResults). */
  create(origin: string, options: unknown): Record<string, unknown> {
    const { clientExtensionResults: _, ...response } = this.emulator.createJSON(
      origin,
      options as CreationOptionsJSON,
    ) as unknown as Record<string, unknown>
    return response
  }

  /** navigator.credentials.get, likewise. */
  get(origin: string, options: unknown): Record<string, unknown> {
    const { clientExtensionResults: _, ...response } = this.emulator.getJSON(
      origin,
      options as RequestOptionsJSON,
    ) as unknown as Record<string, unknown>
    return response
  }
}

export interface CeremonyOptions {
  /**
   * The setup token, as the setup page has it. It is traded for a ticket
   * first (POST /api/auth/setup/start), and the ticket goes to the
   * registration as `context`, as the setup page does it.
   */
  token?: string
  /** Sent as `context` as it is, with no start step. For tests of what the server takes as `context`. */
  context?: string
  /** The origin the authenticator puts in its response. Defaults to the app's origin. */
  origin?: string
  /** Defaults to true, as the web app must send it. */
  createSession?: boolean
}

/** What the setup page does first with the token from its link. The browser keeps the nonce cookie. */
export function startSetup(browser: Browser, token: string, options: RequestOptions = {}): Promise<Response> {
  return browser.request('POST', '/api/auth/setup/start', { body: { token }, ...options })
}

/** startSetup, and the ticket from its answer. Throws if the start was refused. */
export async function ticketFor(browser: Browser, token: string): Promise<string> {
  const response = await startSetup(browser, token)
  if (response.status !== 200) throw new Error(`setup/start answered ${response.status}`)
  const { ticket } = (await response.json()) as { ticket: string }
  return ticket
}

/**
 * What the web app does to register a passkey: with a setup token, the start
 * step; then the options, the authenticator, and verify. Returns the verify
 * response, or the first response that was not 200.
 */
export async function registerPasskey(browser: Browser, authenticator: Authenticator, options: CeremonyOptions = {}): Promise<Response> {
  let context = options.context
  if (options.token !== undefined) {
    const started = await startSetup(browser, options.token)
    if (started.status !== 200) return started
    context = ((await started.json()) as { ticket: string }).ticket
  }
  const optionsResponse = await browser.request('GET', '/api/auth/passkey/generate-register-options', {
    query: context === undefined ? {} : { context },
  })
  if (optionsResponse.status !== 200) return optionsResponse
  const response = authenticator.create(options.origin ?? browser.appOrigin, await optionsResponse.json())
  return browser.request('POST', '/api/auth/passkey/verify-registration', {
    body: { response, createSession: options.createSession ?? true },
  })
}

/** What the web app does to sign in with a passkey. Returns the verify response. */
export async function signInWithPasskey(browser: Browser, authenticator: Authenticator, options: { origin?: string } = {}): Promise<Response> {
  const optionsResponse = await browser.request('GET', '/api/auth/passkey/generate-authenticate-options')
  if (optionsResponse.status !== 200) return optionsResponse
  const response = authenticator.get(options.origin ?? browser.appOrigin, await optionsResponse.json())
  return browser.request('POST', '/api/auth/passkey/verify-authentication', { body: { response } })
}

export interface Enrolled {
  /** Signed in as the profile. */
  browser: Browser
  /** Holds the profile's passkey; use it to sign in again. */
  authenticator: Authenticator
  /** The Cookie header of the session, for tests that build their own requests. */
  cookie: string
}

/**
 * Enrols the profile's first passkey through a setup link and returns a
 * signed-in browser. The profile must exist (syncProfiles) and have no passkey.
 */
export async function enrol(app: Hono, db: Queryable, config: Config, profile: string): Promise<Enrolled> {
  const token = await createSetupToken(db, profile, false)
  const browser = new Browser(app, config.shared.appOrigin)
  const authenticator = new Authenticator()
  const response = await registerPasskey(browser, authenticator, { token })
  if (response.status !== 200) throw new Error(`enrol: registration answered ${response.status}`)
  return { browser, authenticator, cookie: browser.cookieHeader() }
}

/** Signs in again with an enrolled passkey, in a new browser. */
export async function signIn(app: Hono, config: Config, authenticator: Authenticator): Promise<Browser> {
  const browser = new Browser(app, config.shared.appOrigin)
  const response = await signInWithPasskey(browser, authenticator)
  if (response.status !== 200) throw new Error(`signIn: sign-in answered ${response.status}`)
  return browser
}
