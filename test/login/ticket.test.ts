// The setup ticket: POST /api/auth/setup/start trades a setup token for a
// ticket that works for 5 minutes and only with the nonce cookie set on the
// same answer. The token itself never goes into a URL or into the
// `verification` table. See docs/design.md, "Owner login".

import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createSetupToken, sha256 } from '../../src/decide/setup.ts'
import { Authenticator, Browser, registerPasskey, startSetup, ticketFor } from '../helpers/login.ts'
import { countRows, passkeysOf, unusedTokens, useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

const newBrowser = () => new Browser(f.app, f.config.shared.appOrigin)
const link = (profile: string, recover = false) => createSetupToken(f.db.pool, profile, recover)
const NONCE = 'tool-permit.setup_nonce'

/** Options for the ticket in the browser, the authenticator's answer, and a `verify` that sends it. */
async function optionsFor(browser: Browser, ticket: string) {
  const options = await browser.request('GET', '/api/auth/passkey/generate-register-options', { query: { context: ticket } })
  if (options.status !== 200) return { status: options.status, verify: async () => options }
  const response = new Authenticator().create(f.config.shared.appOrigin, await options.json())
  return {
    status: 200,
    verify: () => browser.request('POST', '/api/auth/passkey/verify-registration', { body: { response, createSession: true } }),
  }
}

/** Sends a start request as it is, for the refusals. Each from a new client address, to stay under the rate limit. */
async function rawStart(body: string, headers: Record<string, string>): Promise<Response> {
  return f.app.request(`${f.config.shared.appOrigin}/api/auth/setup/start`, {
    method: 'POST',
    headers: { host: 'localhost:7400', 'x-forwarded-for': newBrowser().ip, ...headers },
    body,
  })
}

describe('POST /api/auth/setup/start', () => {
  it('answers a ticket for a good token, stores only hashes, and sets the nonce cookie', async () => {
    const token = await link('alice')
    const browser = newBrowser()
    const response = await startSetup(browser, token)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const { ticket } = (await response.json()) as { ticket: string }
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const cookies = response.headers.getSetCookie()
    expect(cookies).toHaveLength(1)
    const [pair, ...attributes] = cookies[0]!.split(';').map((part) => part.trim())
    expect(pair!.startsWith(`${NONCE}=`)).toBe(true)
    const nonce = pair!.slice(NONCE.length + 1)
    expect(attributes.map((a) => a.toLowerCase())).toEqual(
      expect.arrayContaining(['httponly', 'samesite=strict', 'path=/api/auth', 'max-age=300']),
    )

    const rows = await f.db.pool.query(
      `SELECT ticket_hash, token_hash, profile, nonce_hash, extract(epoch FROM expires_at - created_at)::int AS lifetime FROM setup_tickets`,
    )
    expect(rows.rows).toEqual([
      { ticket_hash: sha256(ticket), token_hash: sha256(token), profile: 'alice', nonce_hash: sha256(nonce), lifetime: 300 },
    ])
  })

  it('every refusal is the same 401', async () => {
    const good = await link('alice')
    const used = await link('bob')
    expect((await registerPasskey(newBrowser(), new Authenticator(), { token: used })).status).toBe(200)
    const json = { 'content-type': 'application/json', origin: f.config.shared.appOrigin }
    const body = JSON.stringify({ token: good })
    const tries: [string, Promise<Response>][] = [
      ['no Origin', rawStart(body, { 'content-type': 'application/json' })],
      ['another Origin', rawStart(body, { ...json, origin: 'http://evil.localhost:7400' })],
      ['text/plain', rawStart(body, { ...json, 'content-type': 'text/plain' })],
      ['a form', rawStart(`token=${good}`, { ...json, 'content-type': 'application/x-www-form-urlencoded' })],
      ['no content type', rawStart(body, { origin: f.config.shared.appOrigin })],
      ['over 1 KiB', rawStart(`{"token":"${good}"${' '.repeat(1024)}}`, json)],
      ['another key too', rawStart(JSON.stringify({ token: good, profile: 'bob' }), json)],
      ['a repeated key', rawStart(`{"token":"${good}","token":"${good}"}`, json)],
      ['an array', rawStart(JSON.stringify([good]), json)],
      ['not JSON', rawStart('token', json)],
      ['an empty body', rawStart('', json)],
      ['a number', rawStart(JSON.stringify({ token: 1 }), json)],
      ['an unknown token', rawStart(JSON.stringify({ token: randomBytes(32).toString('base64url') }), json)],
      ['a used token', rawStart(JSON.stringify({ token: used }), json)],
    ]
    for (const [name, pending] of tries) {
      const response = await pending
      expect(response.status, name).toBe(401)
      expect(await response.json(), name).toEqual({ error: 'not allowed' })
      expect(response.headers.getSetCookie(), name).toEqual([])
    }
    expect((await f.db.pool.query('SELECT 1 FROM setup_tickets')).rowCount).toBe(0)
    // The control: the same request, well formed, works.
    expect((await rawStart(body, json)).status).toBe(200)
  })

  it('refuses an expired token, and an ordinary token once the profile has a passkey', async () => {
    const expired = await link('alice')
    await f.db.pool.query(`UPDATE setup_tokens SET expires_at = clock_timestamp() - interval '1 second'`)
    expect((await startSetup(newBrowser(), expired)).status).toBe(401)

    const recovery = await link('bob', true)
    expect((await registerPasskey(newBrowser(), new Authenticator(), { token: recovery })).status).toBe(200)
    // A token made after the enrolment, as if by hand: ordinary tokens work only for a profile without passkeys.
    const ordinary = await link('bob')
    expect((await startSetup(newBrowser(), ordinary)).status).toBe(401)
  })

  it('only POST at exactly this path', async () => {
    const browser = newBrowser()
    for (const [method, path] of [
      ['GET', '/api/auth/setup/start'],
      ['PUT', '/api/auth/setup/start'],
      ['POST', '/api/auth/setup/start/'],
      ['POST', '/api/auth/setup%2Fstart'],
      ['POST', '/api/auth//setup/start'],
      ['POST', '/api/auth/SETUP/start'],
    ] as const) {
      const response = await browser.request(method, path, method === 'GET' ? {} : { body: { token: 'x' } })
      expect(response.status, `${method} ${path}`).toBe(404)
    }
  })

  it('is rate limited per client, by Better Auth in the database', async () => {
    const browser = newBrowser()
    const statuses: number[] = []
    for (let n = 0; n < 11; n++) statuses.push((await startSetup(browser, randomBytes(32).toString('base64url'))).status)
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401))
    expect(statuses[10]).toBe(429)
    // Even a good token is refused while the limit holds; another client is not affected.
    const token = await link('alice')
    expect((await startSetup(browser, token)).status).toBe(429)
    expect((await startSetup(newBrowser(), token)).status).toBe(200)
    const rows = await f.db.pool.query(`SELECT key FROM "rateLimit" WHERE key LIKE '%/setup/start%'`)
    expect(rows.rowCount).toBeGreaterThan(0)
  })
})

describe('what the registration takes as context', () => {
  it('a ticket with its cookie enrols (the control)', async () => {
    const token = await link('alice')
    const browser = newBrowser()
    const options = await optionsFor(browser, await ticketFor(browser, token))
    expect(options.status).toBe(200)
    expect((await options.verify()).status).toBe(200)
    expect(await passkeysOf(f, 'alice')).toBe(1)
  })

  it('the raw setup token is refused', async () => {
    const token = await link('alice')
    const browser = newBrowser()
    // Even with a nonce cookie of a ticket of the same token in the browser.
    await ticketFor(browser, token)
    expect((await registerPasskey(browser, new Authenticator(), { context: token })).status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(0)
    expect(await unusedTokens(f, 'alice')).toBe(1)
  })

  it('a ticket without the cookie is refused, at the options and at the verification', async () => {
    const token = await link('alice')
    const ticket = await ticketFor(newBrowser(), token)
    expect((await optionsFor(newBrowser(), ticket)).status).toBe(401)

    const browser = newBrowser()
    const later = await ticketFor(browser, token)
    const options = await optionsFor(browser, later)
    expect(options.status).toBe(200)
    browser.cookies.delete(NONCE)
    expect((await options.verify()).status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(0)
    expect(await unusedTokens(f, 'alice')).toBe(1)
  })

  it("a ticket with another browser's cookie is refused", async () => {
    const token = await link('alice')
    const first = newBrowser()
    const ticket = await ticketFor(first, token)
    const second = newBrowser()
    await ticketFor(second, token)
    expect((await optionsFor(second, ticket)).status).toBe(401)

    // And swapped in between the options and the verification.
    const options = await optionsFor(first, ticket)
    expect(options.status).toBe(200)
    first.cookies.set(NONCE, second.cookies.get(NONCE)!)
    expect((await options.verify()).status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(0)
  })

  it('a ticket older than 5 minutes is refused, by the database clock', async () => {
    const token = await link('alice')
    const browser = newBrowser()
    const ticket = await ticketFor(browser, token)
    await f.db.pool.query(`UPDATE setup_tickets SET expires_at = clock_timestamp() - interval '1 second'`)
    expect((await optionsFor(browser, ticket)).status).toBe(401)

    const again = await ticketFor(browser, token)
    const options = await optionsFor(browser, again)
    await f.db.pool.query(`UPDATE setup_tickets SET expires_at = clock_timestamp() - interval '1 second'`)
    expect((await options.verify()).status).toBe(401)
    expect(await passkeysOf(f, 'alice')).toBe(0)
    expect(await unusedTokens(f, 'alice')).toBe(1)
  })

  it('a ticket works once', async () => {
    const token = await link('alice', true)
    const browser = newBrowser()
    const ticket = await ticketFor(browser, token)
    expect((await optionsFor(browser, ticket)).status).toBe(200)
    expect((await (await optionsFor(browser, ticket)).verify()).status).toBe(200)

    // The same ticket and nonce again, in a browser that is not signed in.
    const replay = newBrowser()
    replay.cookies.set(NONCE, browser.cookies.get(NONCE)!)
    expect((await optionsFor(replay, ticket)).status).toBe(401)
    expect((await f.db.pool.query('SELECT 1 FROM setup_tickets')).rowCount).toBe(0)
    expect(await passkeysOf(f, 'alice')).toBe(1)
  })

  it('a ticket of a token that was used meanwhile is dead', async () => {
    const token = await link('alice')
    const browser = newBrowser()
    const ticket = await ticketFor(browser, token)
    expect((await registerPasskey(newBrowser(), new Authenticator(), { token })).status).toBe(200)
    expect((await optionsFor(browser, ticket)).status).toBe(401)
  })
})

/** Every text, JSON and bytea value in the public tables, with its place. */
async function everyStoredValue(): Promise<{ where: string; text: string | null; bytes: Buffer | null }[]> {
  const columns = await f.db.pool.query<{ table_name: string; column_name: string; data_type: string }>(
    `SELECT table_name, column_name, data_type FROM information_schema.columns
     WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'json', 'jsonb', 'bytea')`,
  )
  const values: { where: string; text: string | null; bytes: Buffer | null }[] = []
  for (const { table_name: table, column_name: column, data_type: type } of columns.rows) {
    const rows = await f.db.pool.query(`SELECT "${column}"${type.startsWith('json') ? '::text' : ''} AS v FROM "${table}" WHERE "${column}" IS NOT NULL`)
    for (const { v } of rows.rows) {
      values.push({ where: `${table}.${column}`, text: Buffer.isBuffer(v) ? null : String(v), bytes: Buffer.isBuffer(v) ? v : null })
    }
  }
  return values
}

/** Every string a stored value could be read as: itself, the strings inside it if it is JSON, and a bytea in base64url and hex. */
function candidates(value: { text: string | null; bytes: Buffer | null }): string[] {
  if (value.bytes !== null) return [value.bytes.toString('base64url'), value.bytes.toString('hex')]
  const text = value.text!
  const found = [text]
  const walk = (v: unknown) => {
    if (typeof v === 'string') found.push(v)
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(walk)
  }
  try {
    walk(JSON.parse(text))
  } catch {
    // Not JSON.
  }
  return found
}

describe('what an enrolment leaves behind', () => {
  it('the raw token is in no text, JSON or bytea column, nor in any request URL or log line', async () => {
    const token = await link('alice')
    const urls: string[] = []
    const watched = (browser: Browser) => {
      const request = browser.request.bind(browser)
      browser.request = (method, path, options = {}) => {
        const url = new URL(path, browser.appOrigin)
        for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value)
        urls.push(url.toString())
        return request(method, path, options)
      }
      return browser
    }
    // One enrolment abandoned after the options, one finished.
    const abandoned = watched(newBrowser())
    expect((await optionsFor(abandoned, await ticketFor(abandoned, token))).status).toBe(200)
    expect((await registerPasskey(watched(newBrowser()), new Authenticator(), { token })).status).toBe(200)

    expect(urls.length).toBeGreaterThan(4)
    for (const url of urls) expect(url).not.toContain(token)
    expect(f.logLines.join('\n')).not.toContain(token)

    const tokenBytes = [Buffer.from(token, 'utf8'), Buffer.from(token, 'base64url')]
    const values = await everyStoredValue()
    // The abandoned enrolment's options are still stored, so the check covers them.
    expect(values.some((value) => value.where === 'verification.value')).toBe(true)
    for (const value of values) {
      if (value.text !== null) {
        expect(value.text, value.where).not.toContain(token)
        expect(value.text, value.where).not.toContain(Buffer.from(token, 'base64url').toString('hex'))
      } else {
        for (const bytes of tokenBytes) expect(value.bytes!.includes(bytes), value.where).toBe(false)
      }
    }
  })

  it('after an abandoned start, once the ticket expired, nothing stored but the token hash can enrol', async () => {
    const token = await link('alice')
    const abandoned = newBrowser()
    const ticket = await ticketFor(abandoned, token)
    expect((await optionsFor(abandoned, ticket)).status).toBe(200)
    // The plugin stored the ticket, as `context`, in `verification`.
    const stored = await f.db.pool.query('SELECT value FROM verification')
    expect(stored.rows.map((row) => JSON.parse(row.value).context)).toEqual([ticket])
    await f.db.pool.query(`UPDATE setup_tickets SET expires_at = clock_timestamp() - interval '1 second'`)

    const tried = new Set<string>()
    for (const value of await everyStoredValue()) {
      for (const candidate of candidates(value)) {
        if (tried.has(candidate)) continue
        tried.add(candidate)
        // As a setup token, at the start. A new client each time, to stay under the rate limit.
        expect((await startSetup(newBrowser(), candidate)).status, `${value.where} as a token`).toBe(401)
        // As a ticket, with the abandoned browser's nonce cookie (in a new client, likewise).
        const withNonce = newBrowser()
        withNonce.cookies.set(NONCE, abandoned.cookies.get(NONCE)!)
        expect((await optionsFor(withNonce, candidate)).status, `${value.where} as a ticket`).toBe(401)
      }
    }
    expect(tried.size).toBeGreaterThan(10)
    expect(tried.has(ticket)).toBe(true)
    expect(await countRows(f, 'passkey')).toBe(0)

    // The control: the token itself, which only the link holds, still works.
    expect((await registerPasskey(newBrowser(), new Authenticator(), { token })).status).toBe(200)
  })
})
