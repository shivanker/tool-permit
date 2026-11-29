// A configuration for tests. The keys are random, so nothing sealed in one
// test opens in another.

import { randomBytes } from 'node:crypto'
import { type Config, loadConfig } from '../../src/config.ts'

export function testConfig(databaseUrl: string, overrides: Record<string, string | undefined> = {}): Config {
  return loadConfig({
    DATABASE_URL: databaseUrl,
    APP_ORIGIN: 'http://localhost:7400',
    MCP_ORIGIN: 'http://localhost:7401',
    PROFILES: 'alice:Alice,bob:Bob',
    BETTER_AUTH_SECRET: randomBytes(32).toString('base64'),
    VAULT_KEY: randomBytes(32).toString('base64'),
    HISTORY_KEY: randomBytes(32).toString('base64'),
    CRON_SECRET: randomBytes(16).toString('hex'),
    ...overrides,
  })
}
