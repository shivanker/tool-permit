// The login's cookies. docs/design.md: Secure, HttpOnly, SameSite=Strict, the
// __Secure- prefix, no cookie cache.

import { describe, expect, it } from 'vitest'
import { createSetupToken } from '../../src/decide/setup.ts'
import { Authenticator, Browser, registerPasskey } from '../helpers/login.ts'
import { type LoginFixture, useLoginFixture } from './fixture.ts'

const https = useLoginFixture({ APP_ORIGIN: 'https://permit.example', MCP_ORIGIN: 'https://mcp.permit.example' })
const local = useLoginFixture()

/** Enrols alice and returns every Set-Cookie line the server sent on the way. */
async function setCookieLines(f: LoginFixture): Promise<string[]> {
  const lines: string[] = []
  const browser = new Browser(f.app, f.config.shared.appOrigin)
  const request = browser.request.bind(browser)
  browser.request = async (...args) => {
    const response = await request(...args)
    lines.push(...response.headers.getSetCookie())
    return response
  }
  const token = await createSetupToken(f.db.pool, 'alice', false)
  expect((await registerPasskey(browser, new Authenticator(), { token })).status).toBe(200)
  return lines
}

const attributes = (line: string) => line.split(';').slice(1).map((part) => part.trim().toLowerCase())

describe('cookies on https', () => {
  it('the session cookie is __Secure-, Secure, HttpOnly and SameSite=Strict', async () => {
    const lines = await setCookieLines(https)
    const session = lines.find((line) => line.startsWith('__Secure-tool-permit.session_token='))
    expect(session).toBeDefined()
    expect(attributes(session!)).toEqual(expect.arrayContaining(['secure', 'httponly', 'samesite=strict', 'path=/']))
    expect(attributes(session!).some((attribute) => attribute.startsWith('domain='))).toBe(false)
  })

  it('every cookie the login sets is __Secure-, Secure, HttpOnly and SameSite=Strict', async () => {
    const lines = await setCookieLines(https)
    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines) {
      expect(line.startsWith('__Secure-tool-permit.'), line.split('=')[0]).toBe(true)
      expect(attributes(line)).toEqual(expect.arrayContaining(['secure', 'httponly', 'samesite=strict']))
    }
  })

  it('there is no session cache cookie: every request reads the session from the database', async () => {
    const lines = await setCookieLines(https)
    expect(lines.some((line) => /session_data|dont_remember/.test(line.split('=')[0]!))).toBe(false)
  })
})

describe('cookies on http://localhost (development)', () => {
  it('the session cookie is HttpOnly and SameSite=Strict, and not Secure, which browsers would drop on http', async () => {
    const lines = await setCookieLines(local)
    const session = lines.find((line) => line.startsWith('tool-permit.session_token='))
    expect(session).toBeDefined()
    expect(attributes(session!)).toEqual(expect.arrayContaining(['httponly', 'samesite=strict']))
    expect(attributes(session!)).not.toContain('secure')
  })
})
