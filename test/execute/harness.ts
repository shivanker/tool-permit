// What the execute tests share: a real Postgres, the fake Google, an executor
// wired to both, and a captured log.

import { randomBytes } from 'node:crypto'
import { inspect } from 'node:util'
import { expect } from 'vitest'
import type { Config } from '../../src/config.ts'
import { createLogger } from '../../src/core/log.ts'
import type { Executor, Outcome } from '../../src/core/types.ts'
import { type CallToolRequest, createExecuteContext, createExecutor } from '../../src/execute/index.ts'
import { callTool } from '../../src/execute/upstream.ts'
import { syncProfiles } from '../../src/migrate.ts'
import { type FakeGoogle, signIn, startFakeGoogle } from '../fake-google/server.ts'
import { testConfig } from '../helpers/config.ts'
import { createTestDatabase, type TestDatabase } from '../helpers/db.ts'

/**
 * Everything written to the console or to stderr in this test file: the SDK
 * writes some errors there, past our logger. Captured once per worker (each
 * test file runs in its own), and checked by expectCleanLog.
 */
const consoleLines: string[] = []
for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  const original = console[method].bind(console)
  console[method] = (...args: unknown[]) => {
    consoleLines.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))).join(' '))
    original(...args)
  }
}
const writeStderr = process.stderr.write.bind(process.stderr)
process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
  consoleLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'))
  return (writeStderr as (...a: unknown[]) => boolean)(chunk, ...rest)
}) as typeof process.stderr.write

/** What the console and stderr received so far in this file. */
export const capturedConsole = (): readonly string[] => consoleLines

export interface Harness {
  db: TestDatabase
  fake: FakeGoogle
  config: Config
  executor: Executor
  /** callTool with the executor's context: the send itself, without a call row. Only tests reach it. */
  callTool(request: CallToolRequest): Promise<Outcome>
  /** Every log line, as written. */
  log: string[]
  /** Values a test sent as arguments, which must never show up in the log. */
  sensitive: string[]
  createConnection(profile?: string): Promise<string>
  /** startConnect, the fake's authorize page, finishConnect. */
  connect(connectionId: string, options?: { profile?: string; session?: string }): Promise<void>
  /** Arguments with values unique to this test, remembered as sensitive. */
  mailArgs(overrides?: Record<string, unknown>): Record<string, unknown>
  /** A beforeSend that allows, and counts how often it was asked. */
  counter(answers?: boolean[]): { beforeSend: () => Promise<boolean>; calls: () => number }
  stop(): Promise<void>
}

export async function startHarness(overrides: Record<string, string> = {}): Promise<Harness> {
  const db = await createTestDatabase()
  const fake = await startFakeGoogle()
  const config = testConfig(db.url, {
    TEST_GOOGLE_BASE_URL: fake.baseUrl,
    GOOGLE_CLIENT_ID: fake.clientId,
    GOOGLE_CLIENT_SECRET: fake.clientSecret,
    ...overrides,
  })
  // The redirect URI that the server sends, registered with the fake as with Google.
  fake.redirectUris.push(`${config.shared.appOrigin}/oauth/callback`)
  await syncProfiles(db.pool, config.shared.profiles)
  const log: string[] = []
  const deps = { config: config.shared, pool: db.pool, log: createLogger((line) => log.push(line)) }
  const executor = createExecutor(deps, config.execute)
  const ctx = createExecuteContext(deps, config.execute)
  const sensitive: string[] = []
  let connections = 0

  const harness: Harness = {
    db,
    fake,
    config,
    executor,
    callTool: (request) => callTool(ctx, request),
    log,
    sensitive,
    createConnection: async (profile = 'alice') => {
      connections += 1
      const result = await db.pool.query<{ id: string }>(
        `INSERT INTO connections (profile, name, kind, url) VALUES ($1, $2, 'gmail', $3) RETURNING id`,
        [profile, `gmail-${connections}`, fake.mcpUrl],
      )
      return result.rows[0]!.id
    },
    connect: async (connectionId, options = {}) => {
      const profile = options.profile ?? 'alice'
      const session = options.session ?? 'session-1'
      const { authorizationUrl } = await executor.startConnect(profile, connectionId, session)
      const query = await signIn(authorizationUrl)
      await executor.finishConnect(profile, session, query)
    },
    mailArgs: (extra = {}) => {
      const tag = randomBytes(6).toString('hex')
      const args = { to: [`dana-${tag}@example.com`], subject: `Subject ${tag}`, body: `Body text ${tag}`, ...extra }
      sensitive.push(`dana-${tag}`, `Subject ${tag}`, `Body text ${tag}`)
      return args
    },
    counter: (answers = []) => {
      let calls = 0
      return {
        beforeSend: async () => {
          const answer = answers[calls] ?? true
          calls += 1
          return answer
        },
        calls: () => calls,
      }
    },
    stop: async () => {
      await fake.stop()
      await db.drop()
    },
  }
  return harness
}

/**
 * Guarantee 21: no log line carries a token, a code, the client secret or an
 * argument. Checks every secret the fake handed out and every argument value
 * the test used.
 */
export function expectCleanLog(harness: Harness): void {
  const secrets = [...harness.fake.issuedSecrets(), harness.fake.clientSecret, ...harness.sensitive]
  expect(harness.log.length).toBeGreaterThan(0)
  for (const line of harness.log) {
    for (const secret of secrets) {
      if (line.includes(secret)) throw new Error(`a log line holds a secret or an argument: ${line.slice(0, 80)}...`)
    }
    // Each line is one JSON object with an event name.
    expect(typeof (JSON.parse(line) as { event?: unknown }).event).toBe('string')
  }
  // The console and stderr too: the SDK writes there, past our logger.
  for (const line of consoleLines) {
    for (const secret of secrets) {
      // The secret is not printed: the message names only where it was found.
      if (line.includes(secret)) throw new Error(`the console received a secret or an argument (${line.length} characters)`)
    }
  }
}

/** The connection's row, for assertions. */
export async function connectionRow(harness: Harness, connectionId: string) {
  const result = await harness.db.pool.query(
    'SELECT status, account_sub, account, generation, tools, tools_fetched_at FROM connections WHERE id = $1',
    [connectionId],
  )
  return result.rows[0] as {
    status: string
    account_sub: string | null
    account: string | null
    generation: number
    tools: { name: string; hash: string }[]
    tools_fetched_at: Date | null
  }
}

export async function secretRow(harness: Harness, connectionId: string) {
  const result = await harness.db.pool.query<{ generation: number; sealed: Buffer; updated_at: Date }>(
    'SELECT generation, sealed, updated_at FROM secrets WHERE connection_id = $1',
    [connectionId],
  )
  return result.rows[0] ?? null
}

export async function policyVersion(harness: Harness, profile = 'alice'): Promise<number> {
  const result = await harness.db.pool.query<{ policy_version: string }>('SELECT policy_version FROM profiles WHERE name = $1', [profile])
  return Number(result.rows[0]!.policy_version)
}

/** The bearer token a recorded request carried. */
export function bearerOf(request: { headers: Record<string, string> }): string | null {
  const header = request.headers.authorization ?? ''
  return header.startsWith('Bearer ') ? header.slice(7) : null
}
