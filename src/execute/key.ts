// The key of an API connection: the owner enters it in the app, and setKey
// stores it. It is checked for its shape only, not tried at the service: the
// first call shows whether it works. See docs/design.md, "The key".

import { catalogueKind, type KeyKind, keyKindTools } from '../core/catalogue.ts'
import { bumpPolicyVersion } from '../core/policy.ts'
import { type ApiKeyInput, ConnectError } from '../core/types.ts'
import { tx } from '../db.ts'
import { type ExecuteContext, loadConnection } from './context.ts'
import { publishKey } from './vault.ts'

const TOKEN = /^[\x21-\x7e]{1,1024}$/
const ACCESS_KEY_ID = /^[A-Z0-9]{16,128}$/
const SECRET_ACCESS_KEY = /^[A-Za-z0-9/+=]{16,128}$/

/** Whether a key has the shape of this kind's keys. */
function fits(kind: KeyKind, key: ApiKeyInput): boolean {
  if (kind.scheme === 'bearer') return 'token' in key && TOKEN.test(key.token)
  return 'accessKeyId' in key && ACCESS_KEY_ID.test(key.accessKeyId) && SECRET_ACCESS_KEY.test(key.secretAccessKey)
}

/**
 * Stores a key under a new generation and makes the connection `connected`.
 * The account changes with each key (`key:<generation>`), so a call made
 * under an earlier key fails its recheck. No error holds the key.
 */
export async function setKey(
  ctx: ExecuteContext,
  profile: string,
  connectionId: string,
  key: ApiKeyInput,
  account: string | null,
): Promise<void> {
  const connection = await loadConnection(ctx.pool, profile, connectionId)
  const kind = connection === null ? null : catalogueKind(connection.kind, ctx.shared)
  if (kind === null) throw new ConnectError('no_such_connection', 'no such connection')
  if (kind.auth !== 'key') throw new ConnectError('wrong_kind', 'this kind signs in and has no key')
  if (!fits(kind, key)) throw new ConnectError('invalid_key', 'the key does not have the shape of a key of this kind')

  const generation = await tx(ctx.pool, async (client) => {
    // The profile's lock first, then the connection's row, as a sign-in does.
    await bumpPolicyVersion(client, profile)
    const updated = await client.query<{ generation: number }>(
      `UPDATE connections
          SET generation = generation + 1, status = 'connected', account_sub = 'key:' || (generation + 1), account = $3,
              tools = $4::jsonb, tools_fetched_at = clock_timestamp()
        WHERE id = $1 AND profile = $2
        RETURNING generation`,
      [connectionId, profile, account, JSON.stringify(keyKindTools(kind))],
    )
    const next = updated.rows[0]?.generation
    if (next === undefined) throw new ConnectError('no_such_connection', 'no such connection')
    await publishKey(client, ctx.config.vaultKey, profile, connectionId, next, key)
    return next
  })
  ctx.log.info('execute.key_stored', { profile, connection: connectionId, generation })
}
