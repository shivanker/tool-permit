// Our SQL migrations hold exactly the schema Better Auth expects. If an
// upgrade of Better Auth changes its tables, this fails, and the change goes
// into a new migration (see the head of migrations/0002_auth.sql).

import { getMigrations } from 'better-auth/db/migration'
import { describe, expect, it } from 'vitest'
import { createLogger } from '../../src/core/log.ts'
import { buildAuth } from '../../src/decide/auth.ts'
import { syncProfiles } from '../../src/migrate.ts'
import { useLoginFixture } from './fixture.ts'

const f = useLoginFixture()

describe('the login schema', () => {
  it('Better Auth finds nothing to migrate in a database migrated from our SQL files', async () => {
    const { library } = buildAuth({ config: f.config.shared, pool: f.db.pool, log: createLogger(() => {}) })
    const plan = await getMigrations(library.options, { throwOnUnsafe: false })
    expect(plan.toBeCreated).toEqual([])
    expect(plan.toBeAdded).toEqual([])
    expect(plan.toBeAddedIndexes).toEqual([])
    expect(plan.unsafeChanges).toEqual([])
    expect(plan.schemaProblems).toEqual([])
    // An empty plan compiles to a lone ";".
    expect((await plan.compileMigrations()).replace(/;/g, '').trim()).toBe('')
  })

  it('every profile has exactly one user, made by migrate, and syncing again changes nothing but the name', async () => {
    const before = await f.db.pool.query('SELECT id, profile, name FROM "user" ORDER BY profile')
    expect(before.rows.map((row) => [row.profile, row.name])).toEqual([
      ['alice', 'Alice'],
      ['bob', 'Bob'],
    ])
    await syncProfiles(f.db.pool, [
      { name: 'alice', displayName: 'Alice A' },
      { name: 'bob', displayName: 'Bob' },
    ])
    const after = await f.db.pool.query('SELECT id, profile, name FROM "user" ORDER BY profile')
    expect(after.rows.map((row) => row.id)).toEqual(before.rows.map((row) => row.id))
    expect(after.rows[0].name).toBe('Alice A')
    await syncProfiles(f.db.pool, f.config.shared.profiles)
  })

  it('a user cannot exist without its profile, and a profile cannot have two users', async () => {
    await expect(
      f.db.pool.query(`INSERT INTO "user" (id, name, email, "emailVerified", profile) VALUES ('x', 'X', 'x@x.invalid', false, 'nobody')`),
    ).rejects.toThrow(/foreign key/)
    await expect(
      f.db.pool.query(`INSERT INTO "user" (id, name, email, "emailVerified", profile) VALUES ('y', 'Y', 'y@y.invalid', false, 'alice')`),
    ).rejects.toThrow(/unique/)
  })

  it('a credential id can be stored once', async () => {
    const user = await f.db.pool.query(`SELECT id FROM "user" WHERE profile = 'alice'`)
    const insert = (id: string) =>
      f.db.pool.query(
        `INSERT INTO passkey (id, "publicKey", "userId", "credentialID", counter, "deviceType", "backedUp") VALUES ($1, 'k', $2, 'same', 0, 'singleDevice', false)`,
        [id, user.rows[0].id],
      )
    await insert('p1')
    await expect(insert('p2')).rejects.toThrow(/unique/)
  })
})
