// The vault: the only code that reads or writes the `secrets` table
// (test/boundaries.test.ts checks this).
//
// A connection's OAuth tokens are one sealed JSON value, sealed with the vault
// key. The associated data names the profile, the connection, the kind and the
// generation, so a value copied to another connection, or kept from an
// earlier sign-in, does not open.
//
// Generations: each sign-in adds one to `connections.generation` and writes
// the tokens under the new number. A refresh writes only under the generation
// its tokens were read with, so a refresh that finishes after a new sign-in
// cannot overwrite the new tokens. See docs/design.md, "Connecting Google".

import type { OAuthDiscoveryState, OAuthTokens } from '@modelcontextprotocol/client'
import { associatedData, open, seal } from '../core/seal.ts'
import type { Client, Queryable } from '../db.ts'

const KIND = 'oauth_tokens'

/** What is stored for a connection. */
export interface StoredTokens {
  tokens: OAuthTokens
  /** The authorization server's metadata, so a refresh need not discover it again. */
  discovery: OAuthDiscoveryState | null
}

function sealTokens(vaultKey: Buffer, profile: string, connectionId: string, generation: number, value: StoredTokens): Buffer {
  return seal(vaultKey, JSON.stringify(value), associatedData.secret(profile, connectionId, KIND, generation))
}

/**
 * The connection's tokens and the generation they belong to, or null if there
 * are none. A value that does not open, or is not of the expected shape,
 * counts as none: nothing is sent without a token we can trust.
 */
export async function readTokens(
  db: Queryable,
  vaultKey: Buffer,
  profile: string,
  connectionId: string,
): Promise<{ generation: number; value: StoredTokens } | null> {
  const result = await db.query<{ generation: number; sealed: Buffer }>(
    'SELECT generation, sealed FROM secrets WHERE connection_id = $1 AND profile = $2 AND kind = $3',
    [connectionId, profile, KIND],
  )
  const row = result.rows[0]
  if (row === undefined) return null
  let value: StoredTokens
  try {
    value = JSON.parse(
      open(vaultKey, row.sealed, associatedData.secret(profile, connectionId, KIND, row.generation)).toString('utf8'),
    ) as StoredTokens
  } catch {
    return null
  }
  if (typeof value?.tokens?.access_token !== 'string') return null
  return { generation: row.generation, value }
}

/**
 * Writes the tokens of a new sign-in under its new generation. Called inside
 * the transaction that publishes the sign-in, which holds the connection's
 * row lock. Replaces the tokens of any older generation.
 */
export async function publishTokens(
  client: Client,
  vaultKey: Buffer,
  profile: string,
  connectionId: string,
  generation: number,
  value: StoredTokens,
): Promise<void> {
  const result = await client.query(
    `INSERT INTO secrets (connection_id, profile, kind, generation, sealed)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (connection_id, kind) DO UPDATE
       SET generation = EXCLUDED.generation, sealed = EXCLUDED.sealed, updated_at = clock_timestamp()
       WHERE secrets.profile = EXCLUDED.profile AND secrets.generation < EXCLUDED.generation`,
    [connectionId, profile, KIND, generation, sealTokens(vaultKey, profile, connectionId, generation, value)],
  )
  if (result.rowCount !== 1) throw new Error('the tokens of a newer sign-in are already stored')
}

/**
 * Writes refreshed tokens, but only if both the stored tokens and the
 * connection still have `generation`. Returns false if a new sign-in came in
 * between: then nothing is written.
 */
export async function updateTokens(
  db: Queryable,
  vaultKey: Buffer,
  profile: string,
  connectionId: string,
  generation: number,
  value: StoredTokens,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE secrets SET sealed = $5, updated_at = clock_timestamp()
     WHERE connection_id = $1 AND profile = $2 AND kind = $3 AND generation = $4
       AND EXISTS (SELECT 1 FROM connections c WHERE c.id = $1 AND c.profile = $2 AND c.generation = $4)`,
    [connectionId, profile, KIND, generation, sealTokens(vaultKey, profile, connectionId, generation, value)],
  )
  return result.rowCount === 1
}

/**
 * Whether the tokens of `generation` are still the stored ones and their
 * connection is still connected. Checked before each request that carries a
 * call, so that a `forget` or a new sign-in since the claim stops a call in
 * flight, also after a refresh.
 */
export async function tokensCurrent(db: Queryable, profile: string, connectionId: string, generation: number): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM secrets s
       JOIN connections c ON c.id = s.connection_id AND c.profile = s.profile
      WHERE s.connection_id = $1 AND s.profile = $2 AND s.kind = $3 AND s.generation = $4
        AND c.generation = $4 AND c.status = 'connected'`,
    [connectionId, profile, KIND, generation],
  )
  return result.rowCount === 1
}

/** Deletes the connection's stored tokens. */
export async function deleteTokens(db: Queryable, profile: string, connectionId: string): Promise<void> {
  await db.query('DELETE FROM secrets WHERE connection_id = $1 AND profile = $2', [connectionId, profile])
}
