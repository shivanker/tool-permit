// pruneLogin: the login's part of the daily job.

import { describe, expect, it } from 'vitest'
import { createLogger } from '../../src/core/log.ts'
import { pruneLogin } from '../../src/decide/auth.ts'
import { createSetupToken } from '../../src/decide/setup.ts'
import { Browser, enrol, ticketFor } from '../helpers/login.ts'
import { useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

const prune = () => pruneLogin({ config: f.config.shared, pool: f.db.pool, log: createLogger(() => {}) })
const count = async (table: string) => (await f.db.pool.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n as number

describe('pruneLogin', () => {
  it('deletes expired challenges, sessions and tickets, and rate-limit rows older than a day, and keeps the rest', async () => {
    // Two of each: one made to look old, one left as it is.
    await enrol(f.app, f.db.pool, f.config, 'alice')
    await enrol(f.app, f.db.pool, f.config, 'bob')
    await f.db.pool.query(`UPDATE session SET "expiresAt" = clock_timestamp() - interval '1 second'
                           WHERE "userId" = (SELECT id FROM "user" WHERE profile = 'alice')`)

    for (let n = 0; n < 2; n++) {
      const browser = new Browser(f.app, f.config.shared.appOrigin)
      expect((await browser.request('GET', '/api/auth/passkey/generate-authenticate-options')).status).toBe(200)
    }
    await f.db.pool.query(`UPDATE verification SET "expiresAt" = clock_timestamp() - interval '1 second'
                           WHERE id = (SELECT min(id) FROM verification)`)

    const token = await createSetupToken(f.db.pool, 'alice', true)
    await ticketFor(new Browser(f.app, f.config.shared.appOrigin), token)
    await ticketFor(new Browser(f.app, f.config.shared.appOrigin), token)
    await f.db.pool.query(`UPDATE setup_tickets SET expires_at = clock_timestamp() - interval '1 second'
                           WHERE ticket_hash = (SELECT ticket_hash FROM setup_tickets LIMIT 1)`)

    await f.db.pool.query('DELETE FROM "rateLimit"')
    await f.db.pool.query(`
      INSERT INTO "rateLimit" (id, key, count, "lastRequest") VALUES
        ('old', 'old-key', 1, (extract(epoch FROM clock_timestamp() - interval '25 hours') * 1000)::bigint),
        ('new', 'new-key', 1, (extract(epoch FROM clock_timestamp() - interval '23 hours') * 1000)::bigint)`)

    const before = { verification: await count('verification'), session: await count('session'), setup_tickets: await count('setup_tickets') }
    expect(await prune()).toEqual({ verifications: 1, sessions: 1, setupTickets: 1, rateLimits: 1 })
    expect(await count('verification')).toBe(before.verification - 1)
    expect(await count('session')).toBe(before.session - 1)
    expect(await count('setup_tickets')).toBe(before.setup_tickets - 1)
    const left = await f.db.pool.query('SELECT key FROM "rateLimit"')
    expect(left.rows).toEqual([{ key: 'new-key' }])
    const sessions = await f.db.pool.query('SELECT u.profile FROM session s JOIN "user" u ON u.id = s."userId"')
    expect(sessions.rows).toEqual([{ profile: 'bob' }])

    // A second run finds nothing more to do.
    expect(await prune()).toEqual({ verifications: 0, sessions: 0, setupTickets: 0, rateLimits: 0 })
  })
})
