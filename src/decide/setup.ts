// One-time setup links: how a profile gets its first passkey, or a new one
// after the owner lost all of theirs. See docs/design.md, "Owner login".
//
// `node src/cli.ts setup-link <profile> [--recover]` makes a random token,
// stores only its SHA-256 in `setup_tokens`, and prints
// `<APP_ORIGIN>/setup#<token>`. The token is in the fragment, so the browser
// does not send it to the server when it loads the page. The setup page then
// hands it to the passkey registration as `context`; src/decide/auth.ts
// checks it there.

import { createHash, randomBytes } from 'node:crypto'
import type { Deps } from '../core/types.ts'
import type { Queryable } from '../db.ts'

/** How long a setup link works. */
export const SETUP_TOKEN_HOURS = 24

/** 256 random bits in base64url, without padding: exactly 43 characters. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

/** The SHA-256 of a token, as stored in `setup_tokens.token_hash`. */
export function hashSetupToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest()
}

/**
 * Reads a token that came from a browser. Returns null for anything that is
 * not the shape we make, so that nothing odd reaches a query.
 */
export function parseSetupToken(value: unknown): string | null {
  return typeof value === 'string' && TOKEN_PATTERN.test(value) ? value : null
}

/**
 * Makes a token for the profile and stores its hash. Returns the token; this
 * is the only place it exists in clear.
 */
export async function createSetupToken(db: Queryable, profile: string, recover: boolean): Promise<string> {
  const token = randomBytes(32).toString('base64url')
  await db.query(
    `INSERT INTO setup_tokens (token_hash, profile, recover, expires_at)
     VALUES ($1, $2, $3, clock_timestamp() + make_interval(hours => $4))`,
    [hashSetupToken(token), profile, recover, SETUP_TOKEN_HOURS],
  )
  return token
}

/**
 * `setup-link <profile> [--recover]`. Prints the link on stdout; refusals go
 * to stderr. The link is the only output that holds the token (the log line
 * names the profile only). Returns the exit code.
 *
 * Refuses a profile that is not in the configuration, and a profile that
 * already has a passkey unless `--recover` is given: an ordinary link would
 * not work for it anyway (the check at registration is the one that counts).
 */
export async function setupLinkCommand(deps: Deps, args: string[]): Promise<number> {
  const recover = args.includes('--recover')
  const rest = args.filter((arg) => arg !== '--recover')
  const profile = rest[0]
  if (rest.length !== 1 || profile === undefined || profile.startsWith('-')) {
    console.error('usage: node src/cli.ts setup-link <profile> [--recover]')
    return 2
  }
  if (!deps.config.profiles.some((known) => known.name === profile)) {
    console.error(`setup-link: there is no profile named ${JSON.stringify(profile)} in PROFILES`)
    return 1
  }

  // The user row is made by `migrate`. Without it a link could never work.
  const found = await deps.pool.query<{ passkeys: number }>(
    `SELECT (SELECT count(*) FROM passkey p WHERE p."userId" = u.id)::int AS passkeys
     FROM "user" u WHERE u.profile = $1`,
    [profile],
  )
  const row = found.rows[0]
  if (row === undefined) {
    console.error('setup-link: the profile has no user row yet; run `node src/cli.ts migrate` first')
    return 1
  }
  if (row.passkeys > 0 && !recover) {
    console.error('setup-link: the profile has a passkey already. To add one without signing in, use --recover.')
    return 1
  }

  const token = await createSetupToken(deps.pool, profile, recover)
  deps.log.info('setup_link_created', { profile, recover })
  console.log(`${deps.config.appOrigin}/setup#${token}`)
  return 0
}
