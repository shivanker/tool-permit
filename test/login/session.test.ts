// Auth.getSession, which every owner route uses. Guarantee 13: "an agent key
// is not a session", and an error is no session.

import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createLogger } from '../../src/core/log.ts'
import { createAuth } from '../../src/decide/auth.ts'
import { createPool } from '../../src/db.ts'
import { enrol } from '../helpers/login.ts'
import { useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

const auth = () => createAuth({ config: f.config.shared, pool: f.db.pool, log: createLogger(() => {}) })
const request = (headers: Record<string, string>) => new Request(`${f.config.shared.appOrigin}/api/me`, { headers })

describe('getSession', () => {
  it('returns the profile, the session id and the user id for a signed-in browser', async () => {
    const { cookie } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const session = await auth().getSession(request({ cookie }))
    const row = await f.db.pool.query(`SELECT s.id, s."userId" FROM session s JOIN "user" u ON u.id = s."userId" WHERE u.profile = 'alice'`)
    expect(session).toEqual({ profile: 'alice', sessionId: row.rows[0].id, userId: row.rows[0].userId })
  })

  it('returns null with no cookie', async () => {
    expect(await auth().getSession(request({}))).toBeNull()
  })

  it('returns null for a garbage cookie', async () => {
    for (const cookie of [
      'tool-permit.session_token=garbage',
      `tool-permit.session_token=${randomBytes(24).toString('base64url')}.${randomBytes(32).toString('base64')}`,
      'tool-permit.session_token=',
      '=;;==',
    ]) {
      expect(await auth().getSession(request({ cookie }))).toBeNull()
    }
  })

  it('returns null for a session token without its signature', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const token = decodeURIComponent(browser.sessionCookie()!).split('.')[0]
    expect(await auth().getSession(request({ cookie: `tool-permit.session_token=${token}` }))).toBeNull()
  })

  it('returns null for a signed-out session', async () => {
    const { browser, cookie } = await enrol(f.app, f.db.pool, f.config, 'alice')
    expect((await browser.request('POST', '/api/auth/sign-out', { body: {} })).status).toBe(200)
    expect(await auth().getSession(request({ cookie }))).toBeNull()
  })

  it('returns null for an expired session, by the database row', async () => {
    const { cookie } = await enrol(f.app, f.db.pool, f.config, 'alice')
    await f.db.pool.query(`UPDATE session SET "expiresAt" = clock_timestamp() - interval '1 second'`)
    expect(await auth().getSession(request({ cookie }))).toBeNull()
  })

  it('returns null for an Authorization: Bearer agent-style key, and for a session token sent as a bearer token', async () => {
    const { browser } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const agentKey = `tpk_${randomBytes(32).toString('base64url')}`
    expect(await auth().getSession(request({ authorization: `Bearer ${agentKey}` }))).toBeNull()
    const sessionToken = decodeURIComponent(browser.sessionCookie()!)
    expect(await auth().getSession(request({ authorization: `Bearer ${sessionToken}` }))).toBeNull()
    expect(await auth().getSession(request({ authorization: `Bearer ${sessionToken.split('.')[0]}` }))).toBeNull()
  })

  it('returns null, and does not throw, when the database cannot be reached', async () => {
    const { cookie } = await enrol(f.app, f.db.pool, f.config, 'alice')
    const pool = createPool('postgres://postgres:postgres@127.0.0.1:1/none')
    try {
      const broken = createAuth({ config: f.config.shared, pool, log: createLogger(() => {}) })
      expect(await broken.getSession(request({ cookie }))).toBeNull()
    } finally {
      await pool.end()
    }
  })
})

describe('passkeyCount', () => {
  it('counts the passkeys of the profile only', async () => {
    expect(await auth().passkeyCount('alice')).toBe(0)
    await enrol(f.app, f.db.pool, f.config, 'alice')
    expect(await auth().passkeyCount('alice')).toBe(1)
    expect(await auth().passkeyCount('bob')).toBe(0)
    expect(await auth().passkeyCount('nobody')).toBe(0)
  })
})
