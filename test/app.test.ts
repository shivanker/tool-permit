import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/create-app.ts'
import { createLogger } from '../src/core/log.ts'
import { migrate, syncProfiles } from '../src/migrate.ts'
import { testConfig } from './helpers/config.ts'
import { type TestDatabase, createTestDatabase } from './helpers/db.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
})
afterAll(async () => {
  await db.drop()
})

describe('migrations', () => {
  it('run once, and a second run applies nothing', async () => {
    expect(await migrate(db.pool)).toEqual([])
    const tables = await db.pool.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
    )
    expect(tables.rows.map((row) => row.table_name)).toEqual(
      expect.arrayContaining(['agents', 'calls', 'connections', 'grants', 'profiles', 'rules', 'secrets']),
    )
  })

  it('every table except profiles and the migration list has a profile column', async () => {
    const without = await db.pool.query(
      `SELECT t.table_name FROM information_schema.tables t
       WHERE t.table_schema = 'public'
         AND t.table_name NOT IN ('profiles', 'schema_migrations')
         AND NOT EXISTS (
           SELECT 1 FROM information_schema.columns c
           WHERE c.table_schema = 'public' AND c.table_name = t.table_name AND c.column_name = 'profile')`,
    )
    // The login library's own tables are checked with the login tests.
    const ours = without.rows.map((row) => row.table_name).filter((name) => !['user', 'session', 'account', 'verification', 'passkey', 'rateLimit'].includes(name))
    expect(ours).toEqual([])
  })

  it('makes the profiles of the configuration and keeps their names current', async () => {
    await syncProfiles(db.pool, [{ name: 'alice', displayName: 'Alice' }])
    await syncProfiles(db.pool, [{ name: 'alice', displayName: 'Alice A' }, { name: 'bob', displayName: 'Bob' }])
    const rows = await db.pool.query('SELECT name, display_name FROM profiles ORDER BY name')
    expect(rows.rows).toEqual([
      { name: 'alice', display_name: 'Alice A' },
      { name: 'bob', display_name: 'Bob' },
    ])
  })

  it('a row cannot point at another profile\'s agent or connection', async () => {
    await syncProfiles(db.pool, [{ name: 'alice', displayName: 'Alice' }, { name: 'bob', displayName: 'Bob' }])
    const agent = await db.pool.query(
      `INSERT INTO agents (profile, name, key_hash) VALUES ('alice', 'a1', '\\x01') RETURNING id`,
    )
    const connection = await db.pool.query(
      `INSERT INTO connections (profile, name, kind, url) VALUES ('bob', 'gmail', 'gmail', 'https://example.test') RETURNING id`,
    )
    await expect(
      db.pool.query(`INSERT INTO grants (profile, agent_id, connection_id) VALUES ('alice', $1, $2)`, [
        agent.rows[0].id,
        connection.rows[0].id,
      ]),
    ).rejects.toThrow(/foreign key/)
  })
})

describe('host names', () => {
  const app = () => createApp({ config: testConfig(db.url), pool: db.pool, log: createLogger(() => {}) })
  const get = (host: string, path: string) => app().request(`http://${host}${path}`, { headers: { host } })

  it('the app host name serves the API and not the agents\' endpoint', async () => {
    expect((await get('localhost:7400', '/api/health')).status).toBe(200)
    expect((await get('localhost:7400', '/mcp/alice')).status).toBe(404)
  })

  it('the agents\' host name serves only the agents\' endpoint', async () => {
    expect((await get('localhost:7401', '/api/health')).status).toBe(404)
    expect((await get('localhost:7401', '/mcp/alice')).status).not.toBe(404)
  })

  it('the cron path passes on the deployment\'s own address, and nothing else does', async () => {
    const lines: string[] = []
    const app = createApp({ config: testConfig(db.url), pool: db.pool, log: createLogger((line) => lines.push(line)) })
    const deployment = 'tool-permit-abc123-claws.vercel.app'
    const send = (path: string, headers: Record<string, string>, method = 'GET') =>
      app.request(`http://${headers.host}${path}`, { method, headers })
    const allowed = () => lines.filter((line) => line.includes('"cron_request"')).map((line) => JSON.parse(line).allowed)

    await send('/api/cron/daily', { host: deployment, 'x-vercel-deployment-url': deployment })
    expect(allowed()).toEqual([true])
    // Without the header, with another one, or another method: refused by the host check.
    expect((await send('/api/cron/daily', { host: deployment })).status).toBe(404)
    expect((await send('/api/cron/daily', { host: deployment, 'x-vercel-deployment-url': 'other.vercel.app' })).status).toBe(404)
    expect((await send('/api/cron/daily', { host: deployment, 'x-vercel-deployment-url': deployment }, 'POST')).status).toBe(404)
    expect(allowed()).toEqual([true, false, false])
    // Every other path on that address is refused, header or not.
    for (const path of ['/api/health', '/', '/mcp/alice', '/api/cron/daily/x']) {
      expect((await send(path, { host: deployment, 'x-vercel-deployment-url': deployment })).status, path).toBe(404)
    }
  })

  it('any other host name gets nothing', async () => {
    expect((await get('evil.example', '/api/health')).status).toBe(404)
    expect((await get('evil.example', '/mcp/alice')).status).toBe(404)
  })
})
