// The vault: the only code that reads or writes the `secrets` table
// (test/boundaries.test.ts checks this).
//
// A connection's OAuth tokens are one sealed JSON value, sealed with the vault
// key. So is the key of an API connection, under the kind `api_key`. The
// associated data names the profile, the connection, the kind and the
// generation, so a value copied to another connection, or kept from an
// earlier sign-in, does not open.
//
// Generations: each sign-in, and each key stored, adds one to `connections.generation` and writes
// the tokens under the new number. A refresh writes only under the generation
// its tokens were read with, so a refresh that finishes after a new sign-in
// cannot overwrite the new tokens. See docs/design.md, "Connecting Google".
//
// Revisions: every write of the tokens adds one to `secrets.revision`. A
// refresh is saved only over the revision its run read, so of two calls that
// refresh at once, the first save stands.

import type { OAuthDiscoveryState, OAuthTokens } from '@modelcontextprotocol/client'
import { bumpPolicyVersion } from '../core/policy.ts'
import { associatedData, open, seal } from '../core/seal.ts'
import type { ApiKeyInput } from '../core/types.ts'
import { type Client, type Pool, type Queryable, tx } from '../db.ts'

const KIND = 'oauth_tokens'
const KEY_KIND = 'api_key'
type SecretKind = typeof KIND | typeof KEY_KIND

/** What is stored for a connection. */
export interface StoredTokens {
  tokens: OAuthTokens
  /** The authorization server's metadata, so a refresh need not discover it again. */
  discovery: OAuthDiscoveryState | null
}

function sealSecret(vaultKey: Buffer, profile: string, connectionId: string, kind: SecretKind, generation: number, value: unknown): Buffer {
  return seal(vaultKey, JSON.stringify(value), associatedData.secret(profile, connectionId, kind, generation))
}

/** A connection's secret of one kind, or null if there is none or it does not open. The caller checks its shape. */
async function readSecret(
  db: Queryable,
  vaultKey: Buffer,
  profile: string,
  connectionId: string,
  kind: SecretKind,
): Promise<{ generation: number; revision: number; value: unknown } | null> {
  const result = await db.query<{ generation: number; revision: number; sealed: Buffer }>(
    'SELECT generation, revision, sealed FROM secrets WHERE connection_id = $1 AND profile = $2 AND kind = $3',
    [connectionId, profile, kind],
  )
  const row = result.rows[0]
  if (row === undefined) return null
  try {
    const text = open(vaultKey, row.sealed, associatedData.secret(profile, connectionId, kind, row.generation)).toString('utf8')
    return { generation: row.generation, revision: row.revision, value: JSON.parse(text) }
  } catch {
    return null
  }
}

/**
 * Writes a secret under its new generation, in place of the one of any older
 * generation. Called inside the transaction that moves the connection to that
 * generation, which holds the connection's row lock.
 */
async function publishSecret(
  client: Client,
  vaultKey: Buffer,
  profile: string,
  connectionId: string,
  kind: SecretKind,
  generation: number,
  value: unknown,
): Promise<void> {
  const result = await client.query(
    `INSERT INTO secrets (connection_id, profile, kind, generation, sealed)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (connection_id, kind) DO UPDATE
       SET generation = EXCLUDED.generation, sealed = EXCLUDED.sealed, revision = secrets.revision + 1,
           updated_at = clock_timestamp()
       WHERE secrets.profile = EXCLUDED.profile AND secrets.generation < EXCLUDED.generation`,
    [connectionId, profile, kind, generation, sealSecret(vaultKey, profile, connectionId, kind, generation, value)],
  )
  if (result.rowCount !== 1) throw new Error('a secret of this or a newer generation is already stored')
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
): Promise<{ generation: number; revision: number; value: StoredTokens } | null> {
  const stored = await readSecret(db, vaultKey, profile, connectionId, KIND)
  if (stored === null) return null
  const value = stored.value as StoredTokens
  if (typeof value?.tokens?.access_token !== 'string') return null
  return { ...stored, value }
}

/** Writes the tokens of a new sign-in under its new generation (see publishSecret). */
export async function publishTokens(
  client: Client,
  vaultKey: Buffer,
  profile: string,
  connectionId: string,
  generation: number,
  value: StoredTokens,
): Promise<void> {
  await publishSecret(client, vaultKey, profile, connectionId, KIND, generation, value)
}

/** The stored key of an API connection and its generation, or null: as readTokens, what does not open counts as none. */
export async function readKey(
  db: Queryable,
  vaultKey: Buffer,
  profile: string,
  connectionId: string,
): Promise<{ generation: number; value: ApiKeyInput } | null> {
  const stored = await readSecret(db, vaultKey, profile, connectionId, KEY_KIND)
  // Only setKey writes this kind, after it checked the shape.
  return stored === null ? null : { generation: stored.generation, value: stored.value as ApiKeyInput }
}

/** Writes a new key under its new generation (see publishSecret). */
export async function publishKey(
  client: Client,
  vaultKey: Buffer,
  profile: string,
  connectionId: string,
  generation: number,
  value: ApiKeyInput,
): Promise<void> {
  await publishSecret(client, vaultKey, profile, connectionId, KEY_KIND, generation, value)
}

/** What became of a refresh that was to be saved. */
export type SaveResult =
  /** Saved; the stored tokens are now this revision. */
  | { kind: 'saved'; revision: number }
  /** Not saved: another run saved a refresh of the same generation first. Its tokens stay. */
  | { kind: 'stale' }
  /** Not saved: the connection was forgotten, signed in again or is no longer connected. */
  | { kind: 'gone' }

/**
 * Writes refreshed tokens, but only if the connection still has `generation`
 * and is connected, and the stored tokens are still `revision`. Runs inside
 * the caller's transaction (the one that holds the connection's refresh
 * lock, see lockRefresh). The connection's row is locked (FOR SHARE), so a
 * sign-in or a needs_reauth, which lock it FOR UPDATE, come strictly before
 * or after.
 */
export async function saveRefresh(
  client: Client,
  vaultKey: Buffer,
  profile: string,
  connectionId: string,
  generation: number,
  revision: number,
  value: StoredTokens,
): Promise<SaveResult> {
  const sealed = sealSecret(vaultKey, profile, connectionId, KIND, generation, value)
  const connection = await client.query<{ generation: number; status: string }>(
    'SELECT generation, status FROM connections WHERE id = $1 AND profile = $2 FOR SHARE',
    [connectionId, profile],
  )
  const row = connection.rows[0]
  if (row === undefined || row.generation !== generation || row.status !== 'connected') return { kind: 'gone' }
  const updated = await client.query<{ revision: number }>(
    `UPDATE secrets SET sealed = $6, revision = revision + 1, updated_at = clock_timestamp()
      WHERE connection_id = $1 AND profile = $2 AND kind = $3 AND generation = $4 AND revision = $5
      RETURNING revision`,
    [connectionId, profile, KIND, generation, revision, sealed],
  )
  const saved = updated.rows[0]
  if (saved !== undefined) return { kind: 'saved', revision: saved.revision }
  const current = await client.query<{ generation: number }>(
    'SELECT generation FROM secrets WHERE connection_id = $1 AND profile = $2 AND kind = $3',
    [connectionId, profile, KIND],
  )
  return current.rows[0]?.generation === generation ? { kind: 'stale' } : { kind: 'gone' }
}

/** saveRefresh in a transaction of its own. */
export async function updateTokens(
  pool: Pool,
  vaultKey: Buffer,
  profile: string,
  connectionId: string,
  generation: number,
  revision: number,
  value: StoredTokens,
): Promise<SaveResult> {
  return tx(pool, (client) => saveRefresh(client, vaultKey, profile, connectionId, generation, revision, value))
}

/**
 * Takes the connection's refresh lock until the end of the caller's
 * transaction: of the refreshes of one connection, in any process, one runs
 * at a time. A transaction-scoped advisory lock, so it also works through
 * PgBouncer in transaction mode, and Postgres frees it when the transaction
 * ends, however it ends. Waiting for it is bounded by the transaction's
 * lock_timeout (15 s, see src/db.ts).
 */
export async function lockRefresh(client: Client, connectionId: string): Promise<void> {
  // The key is a 64-bit hash of the connection's id; a collision between two
  // connections only makes their refreshes wait for each other.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`tool-permit:refresh:${connectionId}`])
}

/**
 * The generation and revision of the stored tokens, with their row locked
 * until the transaction ends. For a decision that must hold only while the
 * tokens are unchanged (marking the connection needs_reauth).
 */
export async function lockTokenRevision(
  client: Client,
  profile: string,
  connectionId: string,
): Promise<{ generation: number; revision: number } | null> {
  const result = await client.query<{ generation: number; revision: number }>(
    'SELECT generation, revision FROM secrets WHERE connection_id = $1 AND profile = $2 AND kind = $3 FOR UPDATE',
    [connectionId, profile, KIND],
  )
  return result.rows[0] ?? null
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

/**
 * Deletes the connection's stored tokens or key and moves its generation on, in one
 * transaction. The new generation is what a run's dispatch mark sees (it
 * cannot read `secrets`): a run that read the old tokens before this commits
 * is refused at its mark, so nothing goes out with tokens the owner removed.
 * The next sign-in moves the generation on again, as always.
 */
export async function forgetTokens(pool: Pool, profile: string, connectionId: string): Promise<void> {
  await tx(pool, async (client) => {
    // The profile's lock first, as every change to a connection takes it
    // (src/core/policy.ts); then the connection's row, as a sign-in locks it.
    await bumpPolicyVersion(client, profile)
    await client.query('SELECT 1 FROM connections WHERE id = $1 AND profile = $2 FOR UPDATE', [connectionId, profile])
    await client.query('DELETE FROM secrets WHERE connection_id = $1 AND profile = $2', [connectionId, profile])
    await client.query('UPDATE connections SET generation = generation + 1 WHERE id = $1 AND profile = $2', [connectionId, profile])
  })
}
