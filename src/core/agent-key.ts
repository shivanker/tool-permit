// Agent keys: the bearer secret an agent sends to /mcp/<profile>.
//
// A key is `tpk_` and 32 random bytes in base64url (43 characters, no
// padding). The server stores only its SHA-256 (`agents.key_hash`), so a copy
// of the database does not hold usable keys. A key is shown once, when the
// owner creates the agent, and never logged.
//
// Both modules that meet keys use this file: the owner's API creates them
// (newAgentKey), the MCP endpoint checks them (agentKeyHash).

import { randomBytes } from 'node:crypto'
import { sha256 } from './hash.ts'

export const AGENT_KEY_PREFIX = 'tpk_'

/** The whole key: the prefix and exactly 43 base64url characters. */
const KEY_FORMAT = /^tpk_[A-Za-z0-9_-]{43}$/

/** Makes a new key. Give `key` to the owner once; store only `hash`. */
export function newAgentKey(): { key: string; hash: Buffer } {
  const key = AGENT_KEY_PREFIX + randomBytes(32).toString('base64url')
  return { key, hash: sha256(key) }
}

/**
 * The hash to look a key up by, or null if the text is not of the key's form.
 * The hash covers the whole key, prefix included.
 */
export function agentKeyHash(key: string): Buffer | null {
  if (!KEY_FORMAT.test(key)) return null
  return sha256(key)
}

/**
 * Reads an `Authorization` header of the form `Bearer tpk_...` and returns the
 * key's hash, or null for anything else (no header, another scheme, extra
 * spaces, a key of the wrong form).
 */
export function bearerKeyHash(header: string | undefined | null): Buffer | null {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null
  return agentKeyHash(header.slice('Bearer '.length))
}
