// The checked sign-in reads the body itself only for a sign-in that Better
// Auth accepted: a refused or rate-limited request costs no parse of ours.
// See `verifySignIn` in src/decide/auth.ts.
//
// A file of its own because it wraps strictParse for every module it loads:
// each call is counted, by a marker that only this test's bodies carry.

import { describe, expect, it, vi } from 'vitest'
import { Browser, enrol } from '../helpers/login.ts'
import { useLoginFixture } from './fixture.ts'

const parsed = vi.hoisted(() => ({ texts: [] as string[] }))
vi.mock('../../src/core/strict-json.ts', async (load) => {
  const real = await load<typeof import('../../src/core/strict-json.ts')>()
  return {
    ...real,
    strictParse: (text: string, options?: Parameters<typeof real.strictParse>[1]) => {
      parsed.texts.push(text)
      return real.strictParse(text, options)
    },
  }
})

const f = useLoginFixture()
const parsesOf = (marker: string) => parsed.texts.filter((text) => text.includes(marker)).length

describe('the checked sign-in', () => {
  it('parses the body of a sign-in that Better Auth accepted, and not of one it refused or rate-limited', async () => {
    const { authenticator } = await enrol(f.app, f.db.pool, f.config, 'alice')

    // The control: a good sign-in is parsed once, for the credential check.
    const browser = new Browser(f.app, f.config.shared.appOrigin)
    const options = await browser.request('GET', '/api/auth/passkey/generate-authenticate-options')
    const response = authenticator.get(f.config.shared.appOrigin, await options.json())
    const good = await browser.request('POST', '/api/auth/passkey/verify-authentication', { body: { response, marker: 'good-1' } })
    expect(good.status).toBe(200)
    expect(parsesOf('good-1')).toBe(1)

    // Refused sign-ins, until the client's limit (10 a minute, the good one
    // and the options request included) is reached.
    const client = new Browser(f.app, f.config.shared.appOrigin)
    const statuses: number[] = []
    for (let n = 0; n < 12; n++) {
      const answer = await client.request('POST', '/api/auth/passkey/verify-authentication', {
        body: { response: { id: `refused-${n}` }, marker: `refused-${n}` },
      })
      statuses.push(answer.status)
    }
    const limited = statuses.flatMap((status, n) => (status === 429 ? [n] : []))
    expect(limited.length).toBeGreaterThan(0)
    expect(statuses.every((status) => status !== 200)).toBe(true)
    for (let n = 0; n < 12; n++) expect(parsesOf(`refused-${n}`)).toBe(0)
  })
})
