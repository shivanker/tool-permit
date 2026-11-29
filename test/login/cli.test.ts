// `node src/cli.ts setup-link <profile> [--recover]`.

import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLogger } from '../../src/core/log.ts'
import { SETUP_TOKEN_HOURS, setupLinkCommand } from '../../src/decide/setup.ts'
import { Authenticator, Browser, enrol, registerPasskey } from '../helpers/login.ts'
import { useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

interface Run {
  code: number
  stdout: string[]
  stderr: string[]
  log: string[]
}

async function run(args: string[]): Promise<Run> {
  const stdout: string[] = []
  const stderr: string[] = []
  const log: string[] = []
  vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => void stdout.push(parts.join(' ')))
  vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => void stderr.push(parts.join(' ')))
  try {
    const code = await setupLinkCommand({ config: f.config.shared, pool: f.db.pool, log: createLogger((line) => log.push(line)) }, args)
    return { code, stdout, stderr, log }
  } finally {
    vi.restoreAllMocks()
  }
}

afterEach(() => vi.restoreAllMocks())

const LINK = /^http:\/\/localhost:7400\/setup#([A-Za-z0-9_-]{43})$/

describe('setup-link', () => {
  it('prints <APP_ORIGIN>/setup#<token>, and the link works', async () => {
    const result = await run(['alice'])
    expect(result.code).toBe(0)
    expect(result.stdout).toHaveLength(1)
    const token = LINK.exec(result.stdout[0]!)?.[1]
    expect(token).toBeDefined()
    expect(result.stderr).toEqual([])

    const response = await registerPasskey(new Browser(f.app, f.config.shared.appOrigin), new Authenticator(), { token: token! })
    expect(response.status).toBe(200)
  })

  it('stores only the SHA-256 of the token, valid for 24 hours by the database clock', async () => {
    const result = await run(['alice'])
    const token = LINK.exec(result.stdout[0]!)![1]!
    const rows = await f.db.pool.query(
      `SELECT token_hash, profile, recover, used_at,
              extract(epoch FROM expires_at - created_at)::int AS lifetime, t::text AS whole_row
       FROM setup_tokens t`,
    )
    expect(rows.rows).toHaveLength(1)
    const row = rows.rows[0]
    expect(row.token_hash).toEqual(createHash('sha256').update(token).digest())
    expect(row).toMatchObject({ profile: 'alice', recover: false, used_at: null })
    expect(row.lifetime).toBe(SETUP_TOKEN_HOURS * 3600)
    // The token itself is nowhere in the row, in any encoding.
    const hex = Buffer.from(token, 'base64url').toString('hex')
    expect(row.whole_row).not.toContain(token)
    expect(row.whole_row).not.toContain(hex)
  })

  it('the link is the only output that holds the token', async () => {
    const result = await run(['alice'])
    const token = LINK.exec(result.stdout[0]!)![1]!
    expect([...result.stderr, ...result.log].join('\n')).not.toContain(token)
    expect(result.log.join('\n')).toContain('setup_link_created')
  })

  it('makes a new token each time', async () => {
    const first = await run(['alice'])
    const second = await run(['alice'])
    expect(first.stdout[0]).not.toEqual(second.stdout[0])
  })

  it('refuses an unknown profile, and stores nothing', async () => {
    const result = await run(['carol'])
    expect(result.code).toBe(1)
    expect(result.stdout).toEqual([])
    expect(result.stderr.join('\n')).toMatch(/no profile named "carol"/)
    expect((await f.db.pool.query('SELECT 1 FROM setup_tokens')).rowCount).toBe(0)
  })

  it('refuses a profile that already has a passkey, unless --recover', async () => {
    await enrol(f.app, f.db.pool, f.config, 'alice')
    await f.db.pool.query('DELETE FROM setup_tokens')

    const refused = await run(['alice'])
    expect(refused.code).toBe(1)
    expect(refused.stdout).toEqual([])
    expect(refused.stderr.join('\n')).toMatch(/--recover/)
    expect((await f.db.pool.query('SELECT 1 FROM setup_tokens')).rowCount).toBe(0)

    const recover = await run(['alice', '--recover'])
    expect(recover.code).toBe(0)
    expect(recover.stdout[0]).toMatch(LINK)
    const rows = await f.db.pool.query('SELECT recover FROM setup_tokens')
    expect(rows.rows).toEqual([{ recover: true }])
  })

  it('--recover also works before the first passkey, and may come first', async () => {
    const result = await run(['--recover', 'bob'])
    expect(result.code).toBe(0)
    expect(result.stdout[0]).toMatch(LINK)
  })

  it('refuses a wrong command line', async () => {
    for (const args of [[], ['alice', 'bob'], ['--recover'], ['--force', 'alice'], ['-x']]) {
      const result = await run(args)
      expect(result.code, args.join(' ')).toBe(2)
      expect(result.stdout).toEqual([])
    }
    expect((await f.db.pool.query('SELECT 1 FROM setup_tokens')).rowCount).toBe(0)
  })
})
