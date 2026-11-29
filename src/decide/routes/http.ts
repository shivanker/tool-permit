// What every route of the owner's API shares: the type of the Hono context,
// refusals, and reading a JSON body.
//
// A route handler never builds an error answer by hand. It throws
// `refuse(status, code)`, and the error handler in src/decide/routes.ts turns
// that into `{ error, code }`. Thrown inside tx(), a refusal also rolls the
// transaction back, so a refused request changes nothing.

import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type * as z from 'zod'
import { strictParse } from '../../core/strict-json.ts'
import type { ApiErrorCode } from '../api-types.ts'
import type { OwnerSession } from '../auth.ts'

/** The Hono environment of the session routes: the middleware puts the session here. */
export interface OwnerEnv {
  Variables: { session: OwnerSession }
}

export type OwnerContext = Context<OwnerEnv>

/** A request body is at most this many bytes. */
export const MAX_BODY_BYTES = 64 * 1024

/** An answer of 4xx that the route chose. Not a failure of the server: it is not logged as one. */
export class ApiRefusal extends Error {
  readonly status: ContentfulStatusCode
  readonly code: ApiErrorCode
  constructor(status: ContentfulStatusCode, code: ApiErrorCode, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const MESSAGES: Partial<Record<ApiErrorCode, string>> = {
  not_found: 'not found',
  signed_out: 'signed out',
  invalid_json: 'the body is not valid JSON',
}

/** Makes a refusal to throw. `message` is shown to the owner; it never holds a secret. */
export function refuse(status: ContentfulStatusCode, code: ApiErrorCode, message?: string): ApiRefusal {
  return new ApiRefusal(status, code, message ?? MESSAGES[code] ?? code.replaceAll('_', ' '))
}

/** The 404 of an id that is not of this profile, the same as for an id that does not exist. */
export function notFound(): ApiRefusal {
  return refuse(404, 'not_found')
}

/** The signed-in owner. Only the session middleware sets it, so a route that runs has one. */
export function sessionOf(c: OwnerContext): OwnerSession {
  return c.get('session')
}

/**
 * Reads the request body as JSON and checks it with a strict Zod schema (one
 * that refuses unknown fields). An empty body counts as `{}`, so a route that
 * takes no input accepts both. A key that repeats in one object is refused,
 * as on the agents' endpoint (src/core/strict-json.ts). The size limit is
 * checked before this, by the body-limit middleware.
 */
export async function readBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const text = await c.req.text()
  const parsed = text === '' ? ({ ok: true, value: {} } as const) : strictParse(text)
  if (!parsed.ok) throw refuse(400, 'invalid_json')
  const checked = schema.safeParse(parsed.value)
  if (!checked.success) {
    // The path and the message of each problem. Zod's messages name fields
    // and types, never the values that were sent.
    const problems = checked.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
    throw refuse(400, 'invalid_body', problems.slice(0, 5).join('; '))
  }
  return checked.data
}

/** Postgres's code for a unique violation. */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505'
}

/** The empty success answer. */
export const OK = { ok: true } as const
