import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig, parseProfiles } from './config.ts'

const key = () => randomBytes(32).toString('base64')

function env(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    DATABASE_URL: 'postgres://localhost/x',
    APP_ORIGIN: 'https://permit.example',
    MCP_ORIGIN: 'https://agents.permit.example',
    PROFILES: 'alice:Alice',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    VAULT_KEY: key(),
    HISTORY_KEY: key(),
    ...overrides,
  }
}

describe('loadConfig', () => {
  it('reads a complete configuration', () => {
    const config = loadConfig(env())
    expect(config.shared.appOrigin).toBe('https://permit.example')
    expect(config.shared.callLifetimeSeconds).toBe(1200)
    expect(config.shared.holdSeconds).toBe(45)
    expect(config.shared.historyKey.length).toBe(32)
    expect(config.execute.vaultKey.length).toBe(32)
    expect(config.execute.google).toBeNull()
    expect(config.shared.vapid).toBeNull()
  })

  it('keeps the vault key and the Google secret out of the shared part', () => {
    const vaultKey = key()
    const config = loadConfig(env({ VAULT_KEY: vaultKey, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'a-client-secret' }))
    const shared = JSON.stringify(config.shared)
    expect(shared).not.toContain('a-client-secret')
    expect(shared).not.toContain(Buffer.from(vaultKey, 'base64').toJSON().data.join(','))
  })

  it.each([
    ['no database', { DATABASE_URL: undefined }],
    ['an origin with a path', { APP_ORIGIN: 'https://permit.example/app' }],
    ['an origin with a trailing slash', { APP_ORIGIN: 'https://permit.example/' }],
    ['http outside localhost', { APP_ORIGIN: 'http://permit.example' }],
    ['one host name for the app and the agents', { MCP_ORIGIN: 'https://permit.example' }],
    ['one host name with another port', { MCP_ORIGIN: 'https://permit.example:8443' }],
    ['a short auth secret', { BETTER_AUTH_SECRET: 'short' }],
    ['no vault key', { VAULT_KEY: undefined }],
    ['a vault key of the wrong size', { VAULT_KEY: randomBytes(16).toString('base64') }],
    ['a vault key that is not base64', { VAULT_KEY: '!'.repeat(44) }],
    ['a key and a key file', { VAULT_KEY_FILE: '/nonexistent' }],
    ['no history key', { HISTORY_KEY: undefined }],
    ['a Google client id without the secret', { GOOGLE_CLIENT_ID: 'id' }],
    ['half of the push keys', { VAPID_PUBLIC_KEY: 'x' }],
    ['a short cron secret', { CRON_SECRET: 'short' }],
    ['a hold over 50 seconds', { HOLD_SECONDS: '55' }],
    ['a lifetime that is not a number', { CALL_LIFETIME_SECONDS: 'soon' }],
    ['a bad profile name', { PROFILES: 'Alice:Alice' }],
    ['the test Google outside localhost', { TEST_GOOGLE_BASE_URL: 'http://127.0.0.1:9' }],
    ['the test API outside localhost', { TEST_API_BASE_URL: 'http://127.0.0.1:9' }],
    ['a proxy flag that is not 1 or 0', { TRUST_PROXY: 'yes' }],
    ['a migrate flag that is not 1 or 0', { SKIP_MIGRATE: 'on' }],
  ])('refuses %s', (_name, overrides) => {
    expect(() => loadConfig(env(overrides))).toThrow(ConfigError)
  })

  it('reads the Node entry\'s flags, off by default', () => {
    expect(loadConfig(env()).shared.trustProxy).toBe(false)
    expect(loadConfig(env()).shared.skipMigrate).toBe(false)
    expect(loadConfig(env({ TRUST_PROXY: '1', SKIP_MIGRATE: 'true' })).shared).toMatchObject({ trustProxy: true, skipMigrate: true })
    expect(loadConfig(env({ TRUST_PROXY: '0', SKIP_MIGRATE: '' })).shared).toMatchObject({ trustProxy: false, skipMigrate: false })
  })

  it('never puts a value in the error', () => {
    try {
      loadConfig(env({ BETTER_AUTH_SECRET: 'hunter2', VAULT_KEY: 'c2VjcmV0LXZhdWx0LWtleQ==' }))
      expect.unreachable()
    } catch (error) {
      expect((error as Error).message).not.toContain('hunter2')
      expect((error as Error).message).not.toContain('c2VjcmV0')
    }
  })

  it('allows one host, the test Google and the test API on localhost', () => {
    const local = { APP_ORIGIN: 'http://localhost:7400', MCP_ORIGIN: 'http://localhost:7400' }
    const config = loadConfig(env({ ...local, TEST_GOOGLE_BASE_URL: 'http://127.0.0.1:9', TEST_API_BASE_URL: 'http://127.0.0.1:8' }))
    expect(config.shared).toMatchObject({ testGoogleBaseUrl: 'http://127.0.0.1:9', testApiBaseUrl: 'http://127.0.0.1:8' })
    expect(loadConfig(env(local)).shared).toMatchObject({ testGoogleBaseUrl: null, testApiBaseUrl: null })
  })
})

describe('parseProfiles', () => {
  it('reads names and display names', () => {
    expect(parseProfiles('alice:Alice A, bob:Bob')).toEqual([
      { name: 'alice', displayName: 'Alice A' },
      { name: 'bob', displayName: 'Bob' },
    ])
  })

  it('refuses a name twice', () => {
    expect(() => parseProfiles('alice:A,alice:B')).toThrow(ConfigError)
  })
})
