// The key of an API connection: how it is stored, replaced and forgotten.
// Guarantees 16 and 31 (a stored key opens only for its own connection, kind
// and generation, and is in no error and no log) and the storage half of 38
// (each key is a new account). What a run does with it is in api.test.ts.

import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { keyKindTools } from '../../src/core/catalogue.ts'
import { associatedData, open, SealError } from '../../src/core/seal.ts'
import { type ApiKeyInput, ConnectError } from '../../src/core/types.ts'
import { readKey } from '../../src/execute/vault.ts'
import { keyKindOf, makeApiConnection } from '../helpers/api-connection.ts'
import { connectionRow, expectCleanLog, type Harness, policyVersion, secretRow, startHarness } from './harness.ts'

let h: Harness

beforeAll(async () => {
  h = await startHarness()
})
afterAll(async () => {
  expectCleanLog(h)
  await h.stop()
})

/** A connection as the owner's API makes it: `new`, with no key and no tools. */
async function newConnection(name: string, kind: 'github' | 'aws', profile = 'alice'): Promise<string> {
  const result = await h.db.pool.query<{ id: string }>('INSERT INTO connections (profile, name, kind, url) VALUES ($1, $2, $3, $4) RETURNING id', [
    profile,
    name,
    kind,
    keyKindOf(kind).url,
  ])
  return result.rows[0]!.id
}

const read = (id: string, profile = 'alice') => readKey(h.db.pool, h.config.execute.vaultKey, profile, id)
const AWS_KEY = { accessKeyId: 'AKIDEXAMPLE00000', secretAccessKey: 'aws/secret+for=tests00' }

function secret<T extends ApiKeyInput>(key: T): T {
  h.sensitive.push('token' in key ? key.token : key.secretAccessKey)
  return key
}

describe('storing a key', () => {
  test('connects the connection under a new generation and account, with our definition of request, and seals the key', async () => {
    const id = await newConnection('gh', 'github')
    const before = await policyVersion(h)
    await h.executor.setKey('alice', id, secret({ token: 'github_pat_first' }), 'my bot')

    const tools = keyKindTools(keyKindOf('github'))
    expect(await connectionRow(h, id)).toMatchObject({ status: 'connected', generation: 1, account_sub: 'key:1', account: 'my bot', tools })
    expect(await policyVersion(h)).toBe(before + 1)
    expect(await read(id)).toEqual({ generation: 1, value: { token: 'github_pat_first' } })
    expect((await secretRow(h, id))!.sealed.toString('latin1')).not.toContain('github_pat_first')

    // Another key is another account, and the first is gone.
    await h.executor.setKey('alice', id, secret({ token: 'github_pat_second' }), null)
    expect(await connectionRow(h, id)).toMatchObject({ status: 'connected', generation: 2, account_sub: 'key:2', account: null })
    expect(await read(id)).toEqual({ generation: 2, value: { token: 'github_pat_second' } })
    const rows = await h.db.pool.query('SELECT 1 FROM secrets WHERE connection_id = $1', [id])
    expect(rows.rowCount).toBe(1)
  })

  test('two keys stored at once get a generation each, and the later one stays', async () => {
    const id = await newConnection('gh-race', 'github')
    await Promise.all(['one', 'two', 'three'].map((name) => h.executor.setKey('alice', id, secret({ token: `race-token-${name}` }), name)))
    const row = await connectionRow(h, id)
    expect(row.generation).toBe(3)
    expect(await read(id)).toEqual({ generation: 3, value: { token: `race-token-${row.account}` } })
  })

  test.each<[string, 'github' | 'aws', ApiKeyInput]>([
    ['an empty token', 'github', { token: '' }],
    ['a token with a space', 'github', { token: 'bad token-value' }],
    ['a token with a line feed at its end', 'github', { token: 'bad-token-value\n' }],
    ['a token that is not ASCII', 'github', { token: 'bad-token-välue' }],
    ['a token over 1024 characters', 'github', { token: 'x'.repeat(1025) }],
    ['an AWS key for GitHub', 'github', AWS_KEY],
    ['a token for AWS', 'aws', { token: 'bad-token-value' }],
    ['an access key id in lower case', 'aws', { ...AWS_KEY, accessKeyId: 'akidexample00000' }],
    ['a short secret', 'aws', { ...AWS_KEY, secretAccessKey: 'bad-secret' }],
    ['a secret with another character', 'aws', { ...AWS_KEY, secretAccessKey: 'bad-secret-value_0000' }],
  ])('%s is refused, the error does not hold it, and nothing changes', async (name, kind, key) => {
    const id = await newConnection(`bad-${name.length}-${kind}`, kind)
    const error = await h.executor.setKey('alice', id, key, null).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ConnectError)
    expect((error as ConnectError).code).toBe('invalid_key')
    for (const value of Object.values(key)) if (value !== '') expect(String((error as Error).stack)).not.toContain(value)
    expect(await connectionRow(h, id)).toMatchObject({ status: 'new', generation: 0, account_sub: null })
    expect(await secretRow(h, id)).toBeNull()
  })

  test('the kind gmail has no key, and a connection of another profile does not exist', async () => {
    const gmail = await h.createConnection()
    await expect(h.executor.setKey('alice', gmail, { token: 'some-token' }, null)).rejects.toMatchObject({ code: 'wrong_kind' })
    const bobs = await newConnection('gh', 'github', 'bob')
    await expect(h.executor.setKey('alice', bobs, { token: 'some-token' }, null)).rejects.toMatchObject({ code: 'no_such_connection' })
    await expect(h.executor.setKey('alice', 'not-an-id', { token: 'some-token' }, null)).rejects.toMatchObject({ code: 'no_such_connection' })
    expect(await secretRow(h, bobs)).toBeNull()
  })
})

describe('a sealed key', () => {
  test('does not open for another connection, profile or generation, nor as tokens', async () => {
    const id = await newConnection('sealed', 'aws')
    const other = await newConnection('sealed-other', 'aws')
    await h.executor.setKey('alice', id, secret(AWS_KEY), null)
    const { sealed, generation } = (await secretRow(h, id))!
    const { vaultKey } = h.config.execute
    expect(JSON.parse(open(vaultKey, sealed, associatedData.secret('alice', id, 'api_key', generation)).toString('utf8'))).toEqual(AWS_KEY)
    for (const wrong of [
      associatedData.secret('alice', other, 'api_key', generation),
      associatedData.secret('bob', id, 'api_key', generation),
      associatedData.secret('alice', id, 'api_key', generation + 1),
      associatedData.secret('alice', id, 'oauth_tokens', generation),
    ]) {
      expect(() => open(vaultKey, sealed, wrong)).toThrow(SealError)
    }
    // Copied to the other connection's row, it counts as no key.
    await h.db.pool.query(`INSERT INTO secrets (connection_id, profile, kind, generation, sealed) VALUES ($1, 'alice', 'api_key', $2, $3)`, [other, generation, sealed])
    expect(await read(other)).toBeNull()
    expect(await read(id, 'bob')).toBeNull()
  })

  test('forget removes it and moves the generation on; deleting the connection takes it along', async () => {
    const id = await newConnection('forgotten', 'github')
    await h.executor.setKey('alice', id, secret({ token: 'forgotten-token' }), null)
    await h.executor.forget('alice', id)
    expect(await secretRow(h, id)).toBeNull()
    expect((await connectionRow(h, id)).generation).toBe(2)

    await h.executor.setKey('alice', id, secret({ token: 'stored-again' }), null)
    expect(await read(id)).toMatchObject({ generation: 3 })
    await h.db.pool.query('DELETE FROM connections WHERE id = $1', [id])
    expect(await secretRow(h, id)).toBeNull()
  })
})

describe('the kinds with a key have no tool server', () => {
  test('a sign-in is refused, also when no Google client is configured', async () => {
    const connection = await makeApiConnection(h.db.pool, 'alice', 'no-sign-in', 'github')
    await expect(h.executor.startConnect('alice', connection.id, 'session-1')).rejects.toMatchObject({ code: 'wrong_kind' })
    const bare = await startHarness({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' })
    try {
      const own = await makeApiConnection(bare.db.pool, 'alice', 'no-sign-in', 'github')
      await expect(bare.executor.startConnect('alice', own.id, 'session-1')).rejects.toMatchObject({ code: 'wrong_kind' })
    } finally {
      await bare.stop()
    }
  })

  test('refreshTools writes our definition again and fetches nothing', async () => {
    const connection = await makeApiConnection(h.db.pool, 'alice', 'own-tools', 'vercel')
    await h.db.pool.query(`UPDATE connections SET tools = '[]' WHERE id = $1`, [connection.id])
    h.fake.requests.length = 0
    await h.executor.refreshTools('alice', connection.id)
    expect((await connectionRow(h, connection.id)).tools).toEqual(keyKindTools(keyKindOf('vercel')))
    expect(h.fake.requests).toHaveLength(0)
  })
})
