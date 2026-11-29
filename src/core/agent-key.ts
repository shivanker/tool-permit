// Agent keys. An agent sends its key as `Authorization: Bearer <key>`.
//
// A key is `tpk_` and 32 random bytes in base64url (43 characters). Only its
// SHA-256 is stored (agents.key_hash): the key has 256 random bits, so a plain
// hash is enough, and the stored hash cannot be turned back into the key.
// The owner sees the key once, when the agent is created.

import { createHash, randomBytes } from 'node:crypto'

const PREFIX = 'tpk_'
const FORM = /^tpk_[A-Za-z0-9_-]{43}$/

/** Makes a new key. `key` goes to the owner once; `hash` goes into agents.key_hash. */
export function newAgentKey(): { key: string; hash: Buffer } {
  const key = PREFIX + randomBytes(32).toString('base64url')
  return { key, hash: hashAgentKey(key) }
}

function hashAgentKey(key: string): Buffer {
  return createHash('sha256').update(key, 'utf8').digest()
}

/**
 * The hash to look up for the value of an Authorization header, or null if
 * the header is missing or not of the form `Bearer tpk_<43 characters>`.
 */
export function parseAgentKey(authorization: string | null | undefined): Buffer | null {
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return null
  const key = authorization.slice('Bearer '.length)
  if (!FORM.test(key)) return null
  return hashAgentKey(key)
}
