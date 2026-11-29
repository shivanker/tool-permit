// Owner login. This file is a placeholder until the login piece lands; it
// fixes the interface that the rest of the decide module is written against.

import { Hono } from 'hono'
import type { Deps } from '../core/types.ts'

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

export function createAuth(_deps: Deps): Auth {
  return {
    routes: new Hono(),
    getSession: async () => null,
    passkeyCount: async () => 0,
  }
}
