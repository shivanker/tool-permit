// The configuration. This is the only file that reads process.env.
//
// loadConfig() returns two parts. `shared` goes to every module. `execute`
// holds the vault key and the Google client secret and goes only to the
// execute module (see docs/design.md, "The three modules and their boundary").

import { readFileSync } from 'node:fs'
import * as z from 'zod'

export interface Profile {
  /** The short name, as in /mcp/<name>. */
  name: string
  displayName: string
}

export interface SharedConfig {
  databaseUrl: string
  /** For migrations. Falls back to databaseUrl. */
  databaseUrlUnpooled: string
  /** The origin of the approval app, for example https://permit.example. No trailing slash. */
  appOrigin: string
  /** The origin that agents use. Equal to appOrigin only in development. */
  mcpOrigin: string
  profiles: Profile[]
  authSecret: string
  /** Seals call arguments, results and confirmation forms. 32 bytes. */
  historyKey: Buffer
  vapid: { publicKey: string; privateKey: string; subject: string } | null
  cronSecret: string | null
  callLifetimeSeconds: number
  holdSeconds: number
  port: number
  /**
   * Node entry only. True when a reverse proxy in front sets X-Forwarded-For;
   * otherwise the Node entry replaces it with the socket's peer address.
   */
  trustProxy: boolean
  /** Node entry only. True to skip the migrations at start. */
  skipMigrate: boolean
  /** Only in tests: the base URL of test/fake-google. See docs/design.md. */
  testGoogleBaseUrl: string | null
  /** Only in tests: where the requests of API connections go, with the real host name in the Host header. */
  testApiBaseUrl: string | null
}

export interface ExecuteConfig {
  /** Seals the secrets table. 32 bytes. */
  vaultKey: Buffer
  google: { clientId: string; clientSecret: string } | null
}

export interface Config {
  shared: SharedConfig
  execute: ExecuteConfig
}

/** A configuration that the server must not start with. The message names the variable, never its value. */
export class ConfigError extends Error {}

const origin = z.string().refine((value) => {
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value
  } catch {
    return false
  }
}, 'must be an origin such as https://permit.example, with no path and no trailing slash')

const optional = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value === '' ? undefined : value))

const integer = (fallback: number, min: number, max: number) =>
  optional.transform((value, context) => {
    if (value === undefined) return fallback
    const number = Number(value)
    if (!Number.isInteger(number) || number < min || number > max) {
      context.addIssue({ code: 'custom', message: `must be a whole number from ${min} to ${max}` })
      return z.NEVER
    }
    return number
  })

// "1" or "true" is on; unset, empty, "0" or "false" is off; anything else is a mistake.
const flag = optional.transform((value, context) => {
  if (value === undefined || value === '0' || value === 'false') return false
  if (value === '1' || value === 'true') return true
  context.addIssue({ code: 'custom', message: 'must be 1 or 0' })
  return z.NEVER
})

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  DATABASE_URL_UNPOOLED: optional,
  APP_ORIGIN: origin,
  MCP_ORIGIN: origin,
  PROFILES: z.string().min(1),
  BETTER_AUTH_SECRET: z.string().min(32, 'must be at least 32 characters'),
  VAULT_KEY: optional,
  VAULT_KEY_FILE: optional,
  HISTORY_KEY: optional,
  HISTORY_KEY_FILE: optional,
  GOOGLE_CLIENT_ID: optional,
  GOOGLE_CLIENT_SECRET: optional,
  VAPID_PUBLIC_KEY: optional,
  VAPID_PRIVATE_KEY: optional,
  VAPID_SUBJECT: optional,
  CRON_SECRET: optional.refine((value) => value === undefined || value.length >= 16, 'must be at least 16 characters'),
  CALL_LIFETIME_SECONDS: integer(1200, 60, 86_400),
  HOLD_SECONDS: integer(45, 1, 50),
  PORT: integer(8080, 1, 65_535),
  TRUST_PROXY: flag,
  SKIP_MIGRATE: flag,
  TEST_GOOGLE_BASE_URL: optional,
  TEST_API_BASE_URL: optional,
})

/** Reads PROFILES: `name:Display Name,name:Display Name`. */
export function parseProfiles(text: string): Profile[] {
  const profiles: Profile[] = []
  for (const part of text.split(',')) {
    const colon = part.indexOf(':')
    const name = (colon === -1 ? part : part.slice(0, colon)).trim()
    const displayName = colon === -1 ? name : part.slice(colon + 1).trim()
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) {
      throw new ConfigError('PROFILES: a profile name must start with a letter and have only a-z, 0-9 and "-"')
    }
    if (displayName === '' || displayName.length > 64) {
      throw new ConfigError('PROFILES: a display name must have 1 to 64 characters')
    }
    if (profiles.some((profile) => profile.name === name)) {
      throw new ConfigError('PROFILES: a profile name is there twice')
    }
    profiles.push({ name, displayName })
  }
  if (profiles.length > 8) throw new ConfigError('PROFILES: at most 8 profiles')
  return profiles
}

/** Reads a 32-byte key, in base64, from the variable or from the file that `<name>_FILE` names. */
function readKey(name: string, value: string | undefined, file: string | undefined): Buffer {
  if ((value === undefined) === (file === undefined)) {
    throw new ConfigError(`set exactly one of ${name} and ${name}_FILE`)
  }
  let text: string
  if (value !== undefined) {
    text = value
  } else {
    try {
      text = readFileSync(file as string, 'utf8')
    } catch {
      throw new ConfigError(`${name}_FILE: cannot read the file`)
    }
  }
  const key = Buffer.from(text.trim(), 'base64')
  // Buffer.from skips characters that are not base64, so check the round trip.
  if (key.length !== 32 || key.toString('base64').replace(/=+$/, '') !== text.trim().replace(/=+$/, '')) {
    throw new ConfigError(`${name}: must be 32 bytes in base64 (for example from: openssl rand -base64 32)`)
  }
  return key
}

function isLocal(originText: string): boolean {
  const url = new URL(originText)
  return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
}

/** Reads and checks the configuration. Throws ConfigError if the server must not start. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = schema.safeParse(env)
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    throw new ConfigError(`configuration: ${problems.join('; ')}`)
  }
  const value = parsed.data

  const local = isLocal(value.APP_ORIGIN)
  if (!local && new URL(value.APP_ORIGIN).protocol !== 'https:') {
    throw new ConfigError('APP_ORIGIN: must be https, except on localhost')
  }
  if (!local && new URL(value.MCP_ORIGIN).protocol !== 'https:') {
    throw new ConfigError('MCP_ORIGIN: must be https, except on localhost')
  }
  if (!local && new URL(value.MCP_ORIGIN).hostname === new URL(value.APP_ORIGIN).hostname) {
    throw new ConfigError('MCP_ORIGIN: must be another host name than APP_ORIGIN, so that cookies never go to the agents\' endpoint')
  }
  for (const name of ['TEST_GOOGLE_BASE_URL', 'TEST_API_BASE_URL'] as const) {
    if (value[name] !== undefined && !local) {
      throw new ConfigError(`${name}: allowed only when APP_ORIGIN is http://localhost or http://127.0.0.1`)
    }
  }

  const pair = <T>(names: string[], values: (string | undefined)[], make: (present: string[]) => T): T | null => {
    const present = values.filter((item) => item !== undefined)
    if (present.length === 0) return null
    if (present.length !== values.length) throw new ConfigError(`set all of ${names.join(', ')}, or none`)
    return make(present as string[])
  }

  const vapid = pair(
    ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'],
    [value.VAPID_PUBLIC_KEY, value.VAPID_PRIVATE_KEY, value.VAPID_SUBJECT],
    ([publicKey, privateKey, subject]) => ({ publicKey: publicKey!, privateKey: privateKey!, subject: subject! }),
  )
  const google = pair(
    ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    [value.GOOGLE_CLIENT_ID, value.GOOGLE_CLIENT_SECRET],
    ([clientId, clientSecret]) => ({ clientId: clientId!, clientSecret: clientSecret! }),
  )

  return {
    shared: {
      databaseUrl: value.DATABASE_URL,
      databaseUrlUnpooled: value.DATABASE_URL_UNPOOLED ?? value.DATABASE_URL,
      appOrigin: value.APP_ORIGIN,
      mcpOrigin: value.MCP_ORIGIN,
      profiles: parseProfiles(value.PROFILES),
      authSecret: value.BETTER_AUTH_SECRET,
      historyKey: readKey('HISTORY_KEY', value.HISTORY_KEY, value.HISTORY_KEY_FILE),
      vapid,
      cronSecret: value.CRON_SECRET ?? null,
      callLifetimeSeconds: value.CALL_LIFETIME_SECONDS,
      holdSeconds: value.HOLD_SECONDS,
      port: value.PORT,
      trustProxy: value.TRUST_PROXY,
      skipMigrate: value.SKIP_MIGRATE,
      testGoogleBaseUrl: value.TEST_GOOGLE_BASE_URL ?? null,
      testApiBaseUrl: value.TEST_API_BASE_URL ?? null,
    },
    execute: {
      vaultKey: readKey('VAULT_KEY', value.VAULT_KEY, value.VAULT_KEY_FILE),
      google,
    },
  }
}
