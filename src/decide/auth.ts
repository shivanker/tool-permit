// Owner login: Better Auth with its passkey plugin, and nothing else.
// See docs/design.md, "Owner login".
//
// Better Auth does the WebAuthn checks, the sessions and the cookies. Our code
// here is three things:
//
//   1. its configuration: passkeys only, a fixed origin, user verification
//      required, strict cookies, rate limits in the database;
//   2. the check of a one-time setup link: a route of our own that trades
//      the link's token for a short ticket (`POST /setup/start`), and the
//      check of that ticket in `resolveUser` and `afterVerification` of the
//      passkey plugin;
//   3. an allow-list of routes in front of Better Auth's handler, so that the
//      many endpoints it registers that we do not use answer 404;
//   4. checks after Better Auth on some of those routes: that a sign-in's
//      credential was not deleted by a recovery meanwhile (`verifySignIn`),
//      and that a sign-out really ended the session (`signOut`).
//
// Users are never made here: `migrate` makes one per profile
// (src/migrate.ts), and a database hook refuses every other insert.

import { AsyncLocalStorage } from 'node:async_hooks'
import { passkey } from '@better-auth/passkey'
import { betterAuth } from 'better-auth'
import { APIError, getSessionFromCtx } from 'better-auth/api'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { setCookie } from 'hono/cookie'
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import { errorName } from '../core/log.ts'
import { strictParse } from '../core/strict-json.ts'
import type { Deps } from '../core/types.ts'
import { hashSetupToken, parseRandomValue, parseSetupToken, randomValue, sha256 } from './setup.ts'

/** A signed-in owner. Every query of the decide module filters by `profile`. */
export interface OwnerSession {
  profile: string
  /** The id of the session row. Used to bind a sign-in at Google to the session that started it. */
  sessionId: string
  userId: string
}

export interface Auth {
  /** The routes under /api/auth: an allow-list in front of the login library. */
  routes: Hono
  /** The session of a request, or null. Never throws: an error is no session. */
  getSession(request: Request): Promise<OwnerSession | null>
  /** How many passkeys the profile has. */
  passkeyCount(profile: string): Promise<number>
}

/** Where the routes are mounted (src/create-app.ts mounts the decide routes at /api, which mount these at /auth). */
export const AUTH_BASE_PATH = '/api/auth'

/**
 * The only requests that reach Better Auth, by method and path under
 * AUTH_BASE_PATH. Everything else answers 404, whatever Better Auth would do
 * with it. The list is in docs/design.md; keep the two the same.
 */
export const ALLOWED_ROUTES: readonly string[] = [
  // Ours, not Better Auth's: see `startSetup`.
  'POST /setup/start',
  'GET /passkey/generate-register-options',
  'POST /passkey/verify-registration',
  'GET /passkey/generate-authenticate-options',
  'POST /passkey/verify-authentication',
  'GET /passkey/list-user-passkeys',
  'GET /get-session',
  'POST /sign-out',
]

/** A signed-in owner may add passkeys up to this many in total. */
export const MAX_PASSKEYS = 4

/**
 * How old a session may be and still add a passkey. Also Better Auth's own
 * `freshAge`, which it applies to its sensitive endpoints (none of which we
 * let through, but the two should agree).
 */
export const FRESH_SESSION_SECONDS = 10 * 60

/** Rate limits, per client IP and path, kept in the `rateLimit` table. */
const RATE_LIMIT = { window: 60, max: 60 }
const PASSKEY_RATE_LIMIT = { window: 60, max: 10 }

/** How long a setup ticket, and the nonce cookie that goes with it, work. */
export const SETUP_TICKET_SECONDS = 5 * 60

/** The largest body that POST /setup/start reads. `{"token":"<43 characters>"}` is 54 bytes. */
const SETUP_START_MAX_BYTES = 1024

/**
 * The largest body that a request to Better Auth may have. The owner API's
 * own limit does not cover /api/auth, which is mounted before it. A passkey
 * response is a few kilobytes.
 */
const LIBRARY_MAX_BYTES = 64 * 1024

/** The one answer to every refused POST /setup/start. It never says which check failed. */
const NOT_ALLOWED = { error: 'not allowed' }

/**
 * The database transaction that Better Auth has open, if any.
 *
 * The passkey plugin stores a new passkey and creates the session in one
 * transaction, and calls our `afterVerification` inside it. The setup-token
 * check must run in that same transaction, so that marking the tokens used,
 * storing the passkey and creating the session commit or roll back together.
 * Better Auth does not hand the transaction to the callback, so the Kysely
 * instance we give it records each transaction it opens here (see
 * `TrackedKysely`), and `afterVerification` runs its SQL on it.
 */
// Kysely's typed query builder is not used (we write SQL by hand), so the
// database type is left open.
// oxlint-disable-next-line no-explicit-any
type AnyDB = any
const openTransaction = new AsyncLocalStorage<Transaction<AnyDB>>()

/** A Kysely instance that records each open transaction in `openTransaction`. */
class TrackedKysely extends Kysely<AnyDB> {
  override transaction() {
    const builder = super.transaction()
    const execute = builder.execute.bind(builder)
    builder.execute = (callback) => execute((trx) => openTransaction.run(trx, () => callback(trx)))
    return builder
  }
}

/** A refusal that Better Auth passes to the browser as it is. It never says which check failed. */
function refused(): APIError {
  return new APIError('UNAUTHORIZED', { message: 'not allowed' })
}

/** How long a row of Better Auth's rate limits is kept after its last request. */
const RATE_LIMIT_KEEP_HOURS = 24

export interface LoginPruneCounts extends Record<string, number> {
  verifications: number
  sessions: number
  setupTickets: number
  rateLimits: number
}

/**
 * The login's part of the daily job: deletes expired rows of `verification`
 * (passkey challenges, which hold setup tickets), expired sessions, expired
 * setup tickets, and rate-limit rows older than a day. Nothing depends on
 * this for safety: every check compares the time itself. These tables are
 * the login library's and not per profile, so the deletes do not filter by
 * profile. Returns how many rows each step deleted.
 */
export async function pruneLogin(deps: Deps): Promise<LoginPruneCounts> {
  const { pool } = deps
  const verifications = await pool.query('DELETE FROM verification WHERE "expiresAt" <= clock_timestamp()')
  const sessions = await pool.query('DELETE FROM session WHERE "expiresAt" <= clock_timestamp()')
  const tickets = await pool.query('DELETE FROM setup_tickets WHERE expires_at <= clock_timestamp()')
  // Better Auth writes "lastRequest" as milliseconds since 1970 from the
  // server's clock; compare it with the database clock in the same unit.
  const rateLimits = await pool.query(
    `DELETE FROM "rateLimit"
     WHERE "lastRequest" < (extract(epoch FROM clock_timestamp() - make_interval(hours => $1)) * 1000)::bigint`,
    [RATE_LIMIT_KEEP_HOURS],
  )
  return {
    verifications: verifications.rowCount ?? 0,
    sessions: sessions.rowCount ?? 0,
    setupTickets: tickets.rowCount ?? 0,
    rateLimits: rateLimits.rowCount ?? 0,
  }
}

/**
 * The GET routes on which Better Auth answers with the signed-in user's data,
 * and so must answer a session of a removed profile as signed out
 * (`readAsConfiguredProfile`).
 */
const READ_AS_CONFIGURED_PROFILE = new Set([
  '/get-session',
  '/passkey/list-user-passkeys',
  '/passkey/generate-register-options',
  '/passkey/generate-authenticate-options',
])

/**
 * The `name=value` pairs of the cookie `name` in a Cookie header, as they
 * were sent, or null if there is none. Every other cookie is left out.
 */
function onlyCookie(header: string | null, name: string): string | null {
  if (header === null) return null
  const kept = header
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair.indexOf('=') > 0 && pair.slice(0, pair.indexOf('=')) === name)
  return kept.length === 0 ? null : kept.join('; ')
}

/** The same answer without its Set-Cookie headers. */
function withoutSetCookie(answer: Response): Response {
  const headers = new Headers(answer.headers)
  headers.delete('set-cookie')
  return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers })
}

/**
 * A limit on the size of a request's body, counted on the bytes as they are
 * read. Hono's bodyLimit believes a Content-Length header and then reads
 * nothing; this one refuses a declared length over the limit at once, and
 * otherwise reads the body and counts it, whatever the header said. The body
 * that was read is handed on.
 */
function limitBody(maxSize: number, onError: (c: Context) => Response): MiddlewareHandler {
  return async (c, next) => {
    const body = c.req.raw.body
    if (body === null) return next()
    const declared = Number(c.req.header('content-length'))
    if (Number.isFinite(declared) && declared > maxSize) return onError(c)
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxSize) {
        await reader.cancel().catch(() => {})
        return onError(c)
      }
      chunks.push(value)
    }
    // The same request with the bytes that were read. (A GET has no body, so it returned above.)
    c.req.raw = new Request(c.req.raw, { method: c.req.raw.method, body: Buffer.concat(chunks) })
    return next()
  }
}

export function createAuth(deps: Deps): Auth {
  return buildAuth(deps).auth
}

/**
 * createAuth, and also the Better Auth instance behind it. Only tests use
 * the instance: they list every endpoint it registered and check that each
 * one outside the allow-list answers 404.
 */
export function buildAuth(deps: Deps) {
  const { config, pool, log } = deps
  const origin = config.appOrigin
  const rpID = new URL(origin).hostname
  // config.ts allows plain http only for localhost, where browsers do not
  // keep Secure cookies. Everywhere else the cookies are Secure and get the
  // __Secure- prefix.
  const secure = new URL(origin).protocol === 'https:'

  const kysely = new TrackedKysely({ dialect: new PostgresDialect({ pool }) })

  // The cookie that ties a setup ticket to the browser that asked for it.
  // Named like Better Auth's cookies, with the __Secure- prefix where the
  // cookie is Secure.
  const nonceCookie = `${secure ? '__Secure-' : ''}tool-permit.setup_nonce`

  // The profiles in the configuration. A profile that was removed from it
  // keeps its rows in the database (its history points at them), but it must
  // give nothing: no session counts, no setup link works, no passkey can be
  // added. Every check below asks this list, not the tables.
  const configured: readonly string[] = config.profiles.map((profile) => profile.name)
  const isConfigured = (profile: unknown): boolean => typeof profile === 'string' && configured.includes(profile)

  const auth = betterAuth({
    appName: 'tool-permit',
    baseURL: origin,
    basePath: AUTH_BASE_PATH,
    secret: config.authSecret,
    // Browsers may call us only from the app's own origin. Better Auth checks
    // the Origin header of requests that carry cookies against this list.
    trustedOrigins: [origin],
    database: { db: kysely, type: 'postgres', transaction: true },

    // No passwords, no email links, no social sign-in. Passkeys come from the plugin below.
    emailAndPassword: { enabled: false },
    socialProviders: {},

    user: {
      additionalFields: {
        // The profile this user belongs to. `input: false`: no request can set it.
        profile: { type: 'string', required: true, input: false, unique: true },
      },
    },
    databaseHooks: {
      user: {
        // Users are made by `migrate` only, one per profile. No request can make one.
        create: { before: async () => false },
      },
      session: {
        // No session is made for a profile that is not in the configuration.
        // The old passkeys of a removed profile stay in the database, and
        // Better Auth would sign them in; this is where that stops. A failed
        // check is a refusal too.
        create: {
          before: async (session) => {
            let profile: unknown = null
            try {
              // In Better Auth's open transaction when there is one (a
              // registration), so the check needs no second connection
              // from the pool while that one is held.
              const found = await sql<{ profile: string }>`SELECT profile FROM "user" WHERE id = ${session.userId}`.execute(
                openTransaction.getStore() ?? kysely,
              )
              profile = found.rows[0]?.profile
            } catch (error) {
              log.error('session_profile_check_failed', { error: errorName(error) })
            }
            if (!isConfigured(profile)) throw refused()
          },
        },
      },
    },

    session: {
      // Every request reads the session from the database, so a sign-out or
      // a deleted session takes effect at once.
      cookieCache: { enabled: false },
      freshAge: FRESH_SESSION_SECONDS,
    },

    advanced: {
      useSecureCookies: secure,
      defaultCookieAttributes: { httpOnly: true, sameSite: 'strict', secure },
      cookiePrefix: 'tool-permit',
      // A POST that carries cookies must come with the app's Origin. These are
      // Better Auth's defaults in production, but it turns the origin check
      // off when NODE_ENV is "test", so we set them here: the tests then run
      // with the checks that production has.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      // The rate limits are per client IP. Vercel sets X-Forwarded-For to the
      // client's address; Better Auth trusts it only when it has one value.
      ipAddress: { ipAddressHeaders: ['x-forwarded-for'] },
      // Better Auth checks at start-up that the tables match what it expects;
      // a mismatch fails every request rather than writing to a wrong table.
      database: { validateSchema: true },
    },

    rateLimit: {
      enabled: true,
      storage: 'database',
      ...RATE_LIMIT,
      // `/setup/start` is our route, not Better Auth's; `startSetup` runs a
      // stand-in request through Better Auth so that this rule counts it.
      customRules: { '/passkey/*': PASSKEY_RATE_LIMIT, '/setup/start': PASSKEY_RATE_LIMIT },
    },

    telemetry: { enabled: false },
    // Better Auth's messages go to our log as short lines. Its extra
    // arguments (error objects, which can hold request data) are dropped.
    logger: {
      level: 'warn',
      log: (level, message) => {
        const fields = { message: message.slice(0, 200) }
        if (level === 'error') log.error('auth_library', fields)
        else log.warn('auth_library', fields)
      },
    },

    plugins: [
      passkey({
        rpID,
        rpName: 'tool-permit',
        // Fixed here, never taken from the request.
        origin,
        authenticatorSelection: {
          residentKey: 'required',
          requireResidentKey: true,
          // Also makes the plugin verify the UV flag on registration and sign-in.
          userVerification: 'required',
        },
        registration: {
          // Registration without a session is allowed, but only through
          // `resolveUser`, which accepts only a live setup ticket that comes
          // with its nonce cookie. Never the setup token itself: the plugin
          // carries `context` in the URL of the options request and stores
          // it in the `verification` table.
          requireSession: false,
          resolveUser: async ({ ctx, context }) => {
            const user = await findTicketUser(context, ctx.getCookie(nonceCookie))
            if (user === null) throw refused()
            return user
          },
          afterVerification: async ({ ctx, user, context }) => {
            const trx = openTransaction.getStore()
            // The plugin opens its transaction only when the request asks for
            // a session (`createSession: true`). Without one, the checks below
            // could not commit together with the passkey, so refuse.
            if (trx === undefined) throw refused()
            const session = await getSessionFromCtx(ctx)
            if (session !== null) {
              // With a session the plugin registers for the session's user
              // and ignores the ticket. A setup or recovery link opened in a
              // signed-in browser would then add a passkey to whoever is
              // signed in (perhaps another profile), leave the link unused
              // and revoke nothing, while the page says it worked. Refuse:
              // the owner signs out and opens the link again.
              // `POST /setup/start` already refuses a signed-in browser; this
              // catches a ticket that was fetched before signing in.
              if (context !== null && context !== undefined) throw refused()
              await checkSignedInAdd(trx, user.id, session.session.id)
            } else {
              await consumeTicket(trx, user.id, context, ctx.getCookie(nonceCookie))
            }
          },
        },
      }),
    ],
  })

  /**
   * The conditions under which the setup token `t`, of the profile whose
   * user is `u`, may still enrol a passkey: unused and unexpired by the
   * database clock, of a configured profile, and, unless it is a recovery
   * token, only while the profile has no passkey. That last part is what
   * makes a second ordinary link, made before the first was used, dead once
   * the first is used.
   */
  const tokenIsGood = sql`t.used_at IS NULL AND t.expires_at > clock_timestamp()
    AND t.profile = ANY(${[...configured]}::text[])
    AND (t.recover OR NOT EXISTS (SELECT 1 FROM passkey p WHERE p."userId" = u.id))`

  /** The same for a ticket `k`: unexpired, with the request's nonce, and its token `t` still good. */
  const ticketIsGood = (ticket: string, nonce: string) => sql`
    k.ticket_hash = ${sha256(ticket)} AND k.nonce_hash = ${sha256(nonce)}
    AND k.expires_at > clock_timestamp() AND k.profile = t.profile AND ${tokenIsGood}`

  /**
   * POST /setup/start, `{ "token": "<setup token>" }`. Checks the token and,
   * if it may enrol, makes a ticket that stands in for it during the
   * enrolment: 256 random bits, valid SETUP_TICKET_SECONDS, usable only with
   * a nonce cookie set on this answer. Only the hashes of the ticket and the
   * nonce are stored. The answer is `{ ticket }`. A browser that is signed
   * in gets 409 `{ code: 'signed_in' }`; every other refusal is the same 401.
   *
   * This is not a session and holds no right of its own: the ticket only
   * says which setup token this browser presented, and the token is checked
   * again each time the ticket is used.
   */
  async function startSetup(c: Context): Promise<Response> {
    const refuse = () => c.json(NOT_ALLOWED, 401)
    try {
      // Only the app's page calls this: its Origin, and a JSON body (which a
      // cross-site form cannot send).
      if (c.req.header('origin') !== origin) return refuse()
      const mediaType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
      if (mediaType !== 'application/json') return refuse()

      const limited = await rateLimit(c.req.raw)
      if (limited !== null) return limited

      // A link opened in a browser that is signed in, to any profile, even
      // one that was removed: the registration would run as that session
      // and not as the link (see `afterVerification`), so it is refused
      // there. Say so here, before the passkey prompt, so that the page can
      // tell the owner to sign out and open the link again. Better Auth's
      // own reading, which throws when it cannot read: that refuses below.
      const session = await auth.api.getSession({ headers: c.req.raw.headers, query: { disableCookieCache: true } })
      if (session !== null) {
        c.header('Cache-Control', 'no-store')
        return c.json({ error: 'signed in', code: 'signed_in' }, 409)
      }

      // Exactly {"token": "..."}: no other key, no repeated key.
      const parsed = strictParse(await c.req.text())
      if (!parsed.ok) return refuse()
      const body = parsed.value
      if (typeof body !== 'object' || body === null || Array.isArray(body)) return refuse()
      if (Object.keys(body).length !== 1) return refuse()
      const token = parseSetupToken((body as { token?: unknown }).token)
      if (token === null) return refuse()

      const ticket = randomValue()
      const nonce = randomValue()
      // The check and the insert in one statement: a ticket exists only for
      // a token that was good at that moment.
      const made = await sql<{ profile: string }>`
        INSERT INTO setup_tickets (ticket_hash, token_hash, profile, nonce_hash, expires_at)
        SELECT ${sha256(ticket)}, t.token_hash, t.profile, ${sha256(nonce)},
               clock_timestamp() + make_interval(secs => ${SETUP_TICKET_SECONDS})
        FROM setup_tokens t JOIN "user" u ON u.profile = t.profile
        WHERE t.token_hash = ${hashSetupToken(token)} AND ${tokenIsGood}
        RETURNING profile`.execute(kysely)
      if (made.rows.length !== 1) return refuse()

      setCookie(c, nonceCookie, nonce, {
        httpOnly: true,
        sameSite: 'Strict',
        secure,
        // Sent only to the login routes, where the ticket is checked.
        path: AUTH_BASE_PATH,
        maxAge: SETUP_TICKET_SECONDS,
      })
      c.header('Cache-Control', 'no-store')
      return c.json({ ticket })
    } catch (error) {
      log.error('setup_start_failed', { error: errorName(error) })
      return refuse()
    }
  }

  /**
   * Better Auth's rate limit, for a route that is not Better Auth's. Its
   * limiter is not exported, but it runs on every request its handler gets,
   * before it looks for an endpoint. So a stand-in request with the same
   * path and client address is counted under the `/setup/start` rule, and
   * then answers 404, as there is no such endpoint in Better Auth. Returns
   * Better Auth's 429 when the limit is reached, or null to go on. Any other
   * answer means Better Auth changed: throw, which refuses.
   */
  async function rateLimit(request: Request): Promise<Response | null> {
    const headers = new Headers()
    const forwarded = request.headers.get('x-forwarded-for')
    if (forwarded !== null) headers.set('x-forwarded-for', forwarded)
    const answer = await auth.handler(new Request(request.url, { method: 'POST', headers }))
    if (answer.status === 429) return answer
    if (answer.status === 404) return null
    throw new Error(`the rate-limit stand-in answered ${answer.status}`)
  }

  /**
   * The user that a setup ticket may register a passkey for, or null. Called
   * when the browser asks for registration options without a session. The
   * real check is repeated in `consumeTicket`, under a lock.
   */
  async function findTicketUser(context: unknown, nonceValue: unknown) {
    const ticket = parseRandomValue(context)
    const nonce = parseRandomValue(nonceValue)
    if (ticket === null || nonce === null) return null
    try {
      const found = await sql<{ id: string; profile: string; name: string }>`
        SELECT u.id, u.profile, u.name
        FROM setup_tickets k
        JOIN setup_tokens t ON t.token_hash = k.token_hash
        JOIN "user" u ON u.profile = t.profile
        WHERE ${ticketIsGood(ticket, nonce)}`.execute(kysely)
      const row = found.rows[0]
      if (row === undefined) return null
      return { id: row.id, name: row.profile, displayName: row.name }
    } catch (error) {
      log.error('setup_ticket_check_failed', { error: errorName(error) })
      return null
    }
  }

  /**
   * A registration through a setup link. Runs in the transaction that then
   * stores the passkey and creates the session; throwing rolls all of it back.
   */
  async function consumeTicket(trx: Transaction<AnyDB>, userId: string, context: unknown, nonceValue: unknown) {
    const ticket = parseRandomValue(context)
    const nonce = parseRandomValue(nonceValue)
    if (ticket === null || nonce === null) throw refused()

    const owner = await sql<{ profile: string }>`SELECT profile FROM setup_tickets WHERE ticket_hash = ${sha256(ticket)}`.execute(trx)
    const profile = owner.rows[0]?.profile
    if (profile === undefined || !isConfigured(profile)) throw refused()

    // Lock the profile's user row. Every registration for the profile takes
    // this lock first, so two of them never check and write at the same time:
    // the second one waits, then sees what the first committed.
    const locked = await sql<{ id: string }>`SELECT id FROM "user" WHERE profile = ${profile} FOR UPDATE`.execute(trx)
    if (locked.rows[0]?.id !== userId) throw refused()

    // The ticket and its token again, now under the lock.
    const live = await sql<{ recover: boolean }>`
      SELECT t.recover
      FROM setup_tickets k
      JOIN setup_tokens t ON t.token_hash = k.token_hash
      JOIN "user" u ON u.profile = t.profile
      WHERE u.id = ${userId} AND ${ticketIsGood(ticket, nonce)}`.execute(trx)
    if (live.rows.length !== 1) throw refused()

    // A recovery link is for a lost or stolen device. What was there before
    // ends here, in this transaction and before the new passkey is stored:
    // every passkey and every session of the profile. If the registration
    // fails after this, all of it rolls back and nothing is lost.
    if (live.rows[0]?.recover === true) {
      await sql`DELETE FROM passkey WHERE "userId" = ${userId}`.execute(trx)
      await sql`DELETE FROM session WHERE "userId" = ${userId}`.execute(trx)
    }

    // Using one token uses them all, and so ends every ticket of the profile.
    await sql`
      UPDATE setup_tokens SET used_at = clock_timestamp()
      WHERE profile = ${profile} AND used_at IS NULL`.execute(trx)
    await sql`DELETE FROM setup_tickets WHERE profile = ${profile}`.execute(trx)
  }

  /**
   * A signed-in owner adds a passkey (the backup passkey right after setup).
   * The session must be fresh, and the profile may have at most MAX_PASSKEYS.
   */
  async function checkSignedInAdd(trx: Transaction<AnyDB>, userId: string, sessionId: string) {
    const locked = await sql<{ profile: string }>`SELECT profile FROM "user" WHERE id = ${userId} FOR UPDATE`.execute(trx)
    if (locked.rows.length !== 1 || !isConfigured(locked.rows[0]?.profile)) throw refused()

    // Claim the old session: check that it is still there, fresh and
    // unexpired, and end it, in one statement. The plugin creates a new
    // session for the browser after this, and the old one is no longer in
    // its cookie. One statement, so a sign-out that commits while this runs
    // cannot slip between a check and the delete: the DELETE waits for the
    // sign-out's lock on the row, then finds no row, and the add is refused.
    const claimed = await sql`
      DELETE FROM session
      WHERE id = ${sessionId} AND "userId" = ${userId}
        AND "createdAt" > clock_timestamp() - make_interval(secs => ${FRESH_SESSION_SECONDS})
        AND "expiresAt" > clock_timestamp()
      RETURNING id`.execute(trx)
    if (claimed.rows.length !== 1) throw refused()

    // If this refuses, the transaction rolls back and the old session is kept.
    if ((await countPasskeys(trx, userId)) >= MAX_PASSKEYS) throw refused()
  }

  async function countPasskeys(trx: Transaction<AnyDB>, userId: string): Promise<number> {
    const result = await sql<{ n: number }>`SELECT count(*)::int AS n FROM passkey WHERE "userId" = ${userId}`.execute(trx)
    return result.rows[0]?.n ?? 0
  }

  const allowed = new Set(ALLOWED_ROUTES)
  const routes = new Hono()
  // Our own route. Hono's routing picks it; the exact path is checked again
  // below, as for every other route. The body limit counts the bytes as
  // they arrive, whatever Content-Length says.
  routes.post(
    '/setup/start',
    limitBody(SETUP_START_MAX_BYTES, (c) => c.json(NOT_ALLOWED, 401)),
    async (c) => {
      if (new URL(c.req.url).pathname !== `${AUTH_BASE_PATH}/setup/start`) return c.json({ error: 'not found' }, 404)
      return startSetup(c)
    },
  )
  routes.all(
    '*',
    limitBody(LIBRARY_MAX_BYTES, (c) => c.json({ error: 'the body is too large' }, 413)),
    async (c) => {
      // The exact path as the browser sent it, not decoded or normalised:
      // Better Auth gets the same request and so the same path.
      const path = new URL(c.req.url).pathname
      const inside = path.startsWith(`${AUTH_BASE_PATH}/`) ? path.slice(AUTH_BASE_PATH.length) : null
      // c.req.method, not Hono's routing, which would let HEAD through as GET.
      // `POST /setup/start` is in the list but handled above; a request that
      // reaches this point with it is spelled differently and is not ours.
      if (inside === null || inside === '/setup/start' || !allowed.has(`${c.req.method} ${inside}`)) {
        return c.json({ error: 'not found' }, 404)
      }
      if (c.req.method === 'POST' && inside === '/sign-out') return signOut(c.req.raw)
      if (c.req.method === 'POST' && inside === '/passkey/verify-authentication') return verifySignIn(c.req.raw)
      if (c.req.method === 'GET' && READ_AS_CONFIGURED_PROFILE.has(inside)) return readAsConfiguredProfile(c.req.raw)
      return auth.handler(c.req.raw)
    },
  )

  /**
   * The GET routes of READ_AS_CONFIGURED_PROFILE. Better Auth reads the
   * session itself and knows nothing of the configuration: for a session it
   * answers with that user's data (the session, the passkeys, or, in the two
   * options routes, the user's credential ids). A session of a profile that
   * was removed from the configuration must answer like no session, as
   * `getSession` below does for our own routes (`migrate` deletes such
   * sessions, but until it runs this is the check that counts). So read the
   * session first; if its profile is not configured, hand Better Auth the
   * same request with only the setup nonce cookie, which gives exactly its
   * signed-out answer (and keeps the signed-out ticket flow of
   * `generate-register-options` working). If the session cannot be read,
   * answer 500 and nothing else. (POST /sign-out does not come here: such a
   * session can still end.)
   */
  async function readAsConfiguredProfile(request: Request): Promise<Response> {
    try {
      const session = await auth.api.getSession({ headers: request.headers, query: { disableCookieCache: true } })
      if (session === null || isConfigured(session.user.profile)) return await auth.handler(request)
      const headers = new Headers(request.headers)
      headers.delete('cookie')
      const nonce = onlyCookie(request.headers.get('cookie'), nonceCookie)
      if (nonce !== null) headers.set('cookie', nonce)
      return await auth.handler(new Request(request.url, { method: 'GET', headers }))
    } catch (error) {
      log.error('session_check_failed', { error: errorName(error) })
      return Response.json({ error: 'session check failed' }, { status: 500, headers: { 'Cache-Control': 'no-store' } })
    }
  }

  /**
   * POST /passkey/verify-authentication, checked after Better Auth.
   *
   * The passkey plugin signs in in separate steps, with no transaction
   * around them: it finds the credential, verifies the signature, updates
   * the credential's counter, and only then inserts the session. A recovery
   * link (see `consumeTicket`) deletes the profile's passkeys and sessions.
   * If the recovery commits after the plugin found the credential but
   * before it inserts the session, the session is new and the recovery did
   * not see it: the lost device would be signed in after all.
   *
   * So once Better Auth has answered with a new session, look in the
   * database: the session must still be there and the credential that was
   * used must still belong to the session's user. One statement, so it sees
   * one moment. That one check is enough, because the session is committed
   * before it runs:
   *   - a recovery that committed before the check deleted the credential
   *     (or the session), so the check finds nothing and refuses;
   *   - a recovery that commits after the check deletes this session too, as
   *     it deletes every session of the profile.
   * When the check refuses or fails, the session is deleted and the answer
   * is a 401 without Better Auth's headers, so the browser gets no cookie.
   * If even the delete fails, the session stays in the table, but nobody
   * holds its token: it went only into the answer we dropped.
   *
   * Better Auth gets every request first, also one whose body we cannot
   * read: its rate limiter counts a request before anything else, and an
   * answer of ours before it would not be counted. Only a 200 that passed
   * the check above keeps its Set-Cookie headers; every other answer of this
   * route loses them, whoever made it.
   */
  async function verifySignIn(request: Request): Promise<Response> {
    const refuse = () => Response.json({ message: 'not allowed' }, { status: 401, headers: { 'Cache-Control': 'no-store' } })

    // A copy of the body, made before Better Auth reads the original. It is
    // read only for a sign-in that Better Auth accepted: a refused or
    // rate-limited request costs no parse of ours, and its copy is dropped
    // unread. (Not cancelled: a cancel of one half of a cloned body waits
    // for the other half, which Better Auth may have left unread.)
    const copy = request.clone()
    const answer = await auth.handler(request)
    if (answer.status !== 200) return withoutSetCookie(answer)

    // The credential the browser signed with: `response.id` of the body.
    // Strict JSON: a repeated key could make us read another id than Better
    // Auth reads.
    let credentialId: string | null = null
    try {
      const parsed = strictParse(await copy.text())
      const response = parsed.ok ? (parsed.value as { response?: { id?: unknown } } | null)?.response : undefined
      const id = typeof response === 'object' && response !== null ? response.id : undefined
      if (typeof id === 'string' && id !== '') credentialId = id
    } catch (error) {
      log.warn('sign_in_body_unreadable', { error: errorName(error) })
    }

    let sessionId: string | null = null
    try {
      const body = (await answer.clone().json()) as { session?: { id?: unknown } } | null
      const id = body?.session?.id
      if (typeof id === 'string' && id !== '') sessionId = id
    } catch (error) {
      log.error('sign_in_answer_unreadable', { error: errorName(error) })
    }
    // A 200 without a session id means Better Auth changed. The answer is
    // dropped, and with it the only copy of the session's token.
    if (sessionId === null) {
      log.error('sign_in_check_failed', { reason: 'no_session_in_answer' })
      return refuse()
    }

    // A sign-in whose credential id we could not read (Better Auth read the
    // body differently) cannot be checked, so it is refused.
    if (credentialId === null) {
      log.warn('sign_in_refused', { reason: 'no_credential_id' })
    } else {
      try {
        const found = await pool.query(
          `SELECT 1 FROM session s
           JOIN passkey p ON p."userId" = s."userId"
           WHERE s.id = $1 AND p."credentialID" = $2`,
          [sessionId, credentialId],
        )
        if (found.rowCount === 1) return answer
        log.warn('sign_in_refused', { reason: 'credential_gone' })
      } catch (error) {
        log.error('sign_in_check_failed', { error: errorName(error) })
      }
    }
    try {
      await pool.query('DELETE FROM session WHERE id = $1', [sessionId])
    } catch (error) {
      log.error('sign_in_session_delete_failed', { error: errorName(error) })
    }
    return refuse()
  }

  /**
   * POST /sign-out, checked. Better Auth's sign-out catches a failed delete
   * of the session row, clears the cookie anyway and answers success; the
   * session would then stay valid while the owner thinks it ended. So read
   * the session first, let Better Auth sign out, then look in the database:
   * if the row is still there, or anything cannot be read, answer 500
   * without Better Auth's headers. The browser keeps its cookie and can try
   * again.
   */
  async function signOut(request: Request): Promise<Response> {
    const failed = () => Response.json({ error: 'sign-out failed' }, { status: 500, headers: { 'Cache-Control': 'no-store' } })
    try {
      // Better Auth's own reading, without our profile check: a session of
      // a removed profile must end too. It throws when it cannot read.
      const before = await auth.api.getSession({ headers: request.headers, query: { disableCookieCache: true } })
      const answer = await auth.handler(request)
      // No session to end (or a refusal, such as the origin check): nothing to verify.
      if (before === null || answer.status !== 200) return answer
      const left = await pool.query('SELECT 1 FROM session WHERE id = $1', [before.session.id])
      if (left.rowCount === 0) return answer
      log.error('sign_out_failed', { reason: 'session_remains' })
      return failed()
    } catch (error) {
      log.error('sign_out_failed', { error: errorName(error) })
      return failed()
    }
  }

  const ownerAuth: Auth = {
    routes,

    async getSession(request) {
      try {
        const result = await auth.api.getSession({ headers: request.headers, query: { disableCookieCache: true } })
        if (result === null) return null
        const profile: unknown = result.user.profile
        // A session of a profile that was removed from the configuration is
        // no session. `migrate` deletes such sessions, but until it runs (and
        // if it never does) this check is the one that counts.
        if (typeof profile !== 'string' || !isConfigured(profile)) return null
        return { profile, sessionId: result.session.id, userId: result.user.id }
      } catch (error) {
        log.error('session_check_failed', { error: errorName(error) })
        return null
      }
    },

    async passkeyCount(profile) {
      const result = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM passkey p JOIN "user" u ON u.id = p."userId" WHERE u.profile = $1`,
        [profile],
      )
      return result.rows[0]?.n ?? 0
    },
  }
  return { auth: ownerAuth, library: auth }
}
