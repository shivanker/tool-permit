// Origin and user verification, on registration and on sign-in. Guarantee 15,
// "wrong origin and missing user verification fail".
//
// These are the guard for every upgrade of Better Auth (advisory
// GHSA-gv75-j3v8-3crm was about exactly these two checks). Each refusal test
// has a control next to it: the same steps with only the one thing changed
// back succeed. So a refusal cannot pass for an unrelated reason, and if
// Better Auth stopped checking, the refusal test would get a 200 and fail.

import { describe, expect, it } from 'vitest'
import { createSetupToken } from '../../src/decide/setup.ts'
import { Authenticator, Browser, enrol, registerPasskey, signInWithPasskey, ticketFor } from '../helpers/login.ts'
import { countRows, passkeysOf, unusedTokens, useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

const newBrowser = () => new Browser(f.app, f.config.shared.appOrigin)
// The authenticator accepts this origin for the RP ID `localhost` (a
// subdomain), as a browser on that subdomain would; only the server's origin
// check can refuse it.
const OTHER_ORIGINS = ['http://evil.localhost:7400', 'http://localhost:7401', 'https://localhost:7400']

describe('registration', () => {
  it('a response made for the app origin is accepted (the control)', async () => {
    const token = await createSetupToken(f.db.pool, 'alice', false)
    expect((await registerPasskey(newBrowser(), new Authenticator(), { token })).status).toBe(200)
  })

  it('a response made for another origin is refused', async () => {
    const token = await createSetupToken(f.db.pool, 'alice', false)
    for (const origin of OTHER_ORIGINS) {
      const response = await registerPasskey(newBrowser(), new Authenticator(), { token, origin })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 'FAILED_TO_VERIFY_REGISTRATION' })
    }
    expect(await countRows(f, 'passkey')).toBe(0)
    expect(await unusedTokens(f, 'alice')).toBe(1)
  })

  it('a response for the app origin but another relying-party id is refused', async () => {
    const token = await createSetupToken(f.db.pool, 'alice', false)
    const browser = newBrowser()
    const ticket = await ticketFor(browser, token)
    const optionsResponse = await browser.request('GET', '/api/auth/passkey/generate-register-options', { query: { context: ticket } })
    const options = (await optionsResponse.json()) as { rp: { id: string; name: string } }
    // The authenticator signs for permit.example; the emulator accepts the
    // app origin for it as a related origin, so the origin in the response
    // is right and only the relying-party id is wrong.
    options.rp.id = 'permit.example'
    const origin = f.config.shared.appOrigin
    const { clientExtensionResults: _, ...response } = new Authenticator().emulator.createJSON(origin, options as never, [origin]) as unknown as Record<string, unknown>
    const verify = await browser.request('POST', '/api/auth/passkey/verify-registration', { body: { response, createSession: true } })
    expect(verify.status).toBe(400)
    expect(await verify.json()).toMatchObject({ code: 'FAILED_TO_VERIFY_REGISTRATION' })
    expect(await countRows(f, 'passkey')).toBe(0)
    expect(await unusedTokens(f, 'alice')).toBe(1)
  })

  it('a response with the user-verification flag unset is refused', async () => {
    const token = await createSetupToken(f.db.pool, 'alice', false)
    const authenticator = new Authenticator()
    authenticator.userVerified = false
    const response = await registerPasskey(newBrowser(), authenticator, { token })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'FAILED_TO_VERIFY_REGISTRATION' })
    expect(await countRows(f, 'passkey')).toBe(0)
    expect(await unusedTokens(f, 'alice')).toBe(1)

    // The control: the same authenticator with the flag set enrols.
    authenticator.userVerified = true
    expect((await registerPasskey(newBrowser(), authenticator, { token })).status).toBe(200)
  })

  it('a signed-in owner adding a passkey is held to the same checks', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const response = await registerPasskey(browser, new Authenticator(), { origin: OTHER_ORIGINS[0] })
    expect(response.status).toBe(400)
    const unverified = new Authenticator()
    unverified.userVerified = false
    expect((await registerPasskey(browser, unverified)).status).toBe(400)
    expect(await passkeysOf(f, 'alice')).toBe(1)
  })

  it('the options ask the authenticator for user verification and a discoverable credential', async () => {
    const token = await createSetupToken(f.db.pool, 'alice', false)
    const browser = newBrowser()
    const ticket = await ticketFor(browser, token)
    const response = await browser.request('GET', '/api/auth/passkey/generate-register-options', { query: { context: ticket } })
    const options = (await response.json()) as { rp: unknown; authenticatorSelection: unknown }
    expect(options.rp).toEqual({ id: 'localhost', name: 'tool-permit' })
    expect(options.authenticatorSelection).toMatchObject({ residentKey: 'required', requireResidentKey: true, userVerification: 'required' })
  })
})

describe('sign-in', () => {
  it('a response made for the app origin is accepted (the control)', async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    expect((await signInWithPasskey(newBrowser(), authenticator)).status).toBe(200)
  })

  it('a response made for another origin is refused', async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const sessionsBefore = await countRows(f, 'session')
    for (const origin of OTHER_ORIGINS) {
      const browser = newBrowser()
      const response = await signInWithPasskey(browser, authenticator, { origin })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 'AUTHENTICATION_FAILED' })
      expect(browser.sessionCookie()).toBeUndefined()
    }
    expect(await countRows(f, 'session')).toBe(sessionsBefore)
  })

  it('a response with the user-verification flag unset is refused', async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const sessionsBefore = await countRows(f, 'session')
    authenticator.userVerified = false
    const browser = newBrowser()
    const response = await signInWithPasskey(browser, authenticator)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'AUTHENTICATION_FAILED' })
    expect(browser.sessionCookie()).toBeUndefined()
    expect(await countRows(f, 'session')).toBe(sessionsBefore)

    // The control: the same passkey with the flag set signs in.
    authenticator.userVerified = true
    expect((await signInWithPasskey(newBrowser(), authenticator)).status).toBe(200)
  })

  it('the options ask the authenticator for user verification', async () => {
    const response = await newBrowser().request('GET', '/api/auth/passkey/generate-authenticate-options')
    const options = (await response.json()) as { rpId: unknown; userVerification: unknown }
    expect(options.rpId).toBe('localhost')
    expect(options.userVerification).toBe('required')
  })
})
