// A lost answer to the COMMIT of a new call. Postgres can commit the insert
// and lose the connection before the server hears back; then the call may
// exist and the owner may approve it, so the agent must not be told that
// nothing was stored. An error before the COMMIT was sent keeps the definite
// "nothing was stored" answer.

import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createLogger } from '../../src/core/log.ts'
import type { Deps } from '../../src/core/types.ts'
import type { Pool } from '../../src/db.ts'
import { testConfig } from '../helpers/config.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { lockAtCommit, waitForBackend } from '../helpers/lost-connection.ts'
import { SEND_ARGS, grant, makeConnection, makeProfiles } from '../core/fixtures.ts'
import { type KeyedAgent, callRequest, callRows, fakeRunner, makeKeyedAgent, post, resultText, submitApp } from './helpers.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
  await makeProfiles(db.pool)
})

afterAll(async () => {
  await db.drop()
})

/**
 * When a statement's text matches `at`:
 * - `after_commit`: the statement is sent, then the answer is "lost" (an error);
 * - `before_send`: the statement is never sent; an error instead.
 * After that, every query fails if `brokenAfter` is set (the database went away).
 */
function lossyPool(at: (sql: string) => boolean, mode: 'after_commit' | 'before_send', brokenAfter: boolean): Pool {
  const real = db.pool
  let broken = false
  // Only the first matching statement is lost.
  let fired = false
  const textOf = (sql: unknown) => (typeof sql === 'string' ? sql : String((sql as { text?: unknown }).text))
  const guard = () => {
    if (broken) throw new Error('connection terminated')
  }
  return {
    query: (async (sql: unknown, params?: unknown) => {
      guard()
      return real.query(sql as string, params as unknown[])
    }) as Pool['query'],
    connect: async () => {
      guard()
      const client = await real.connect()
      const query = client.query
      const release = client.release
      const original = query.bind(client)
      // The client goes back to the shared pool: undo the wrapping then.
      client.release = ((destroy?: boolean | Error) => {
        client.query = query
        client.release = release
        return release.call(client, destroy)
      }) as typeof client.release
      client.query = (async (sql: unknown, params?: unknown) => {
        guard()
        if (!fired && at(textOf(sql))) {
          fired = true
          if (mode === 'after_commit') await original(sql as string, params as unknown[])
          if (brokenAfter) broken = true
          throw new Error('connection terminated unexpectedly')
        }
        return original(sql as string, params as unknown[])
      }) as typeof client.query
      return client
    },
  } as unknown as Pool
}

async function world(): Promise<{ agent: KeyedAgent; tool: string; deps: Deps }> {
  const deps: Deps = { config: testConfig(db.url, { HOLD_SECONDS: '1' }).shared, pool: db.pool, log: createLogger(() => {}) }
  const suffix = randomBytes(3).toString('hex')
  const agent = await makeKeyedAgent(db.pool, 'alice', `agent-${suffix}`)
  const connection = await makeConnection(db.pool, deps, 'alice', `gmail-${suffix}`)
  await grant(db.pool, 'alice', agent.id, connection.id)
  return { agent, tool: `gmail-${suffix}__send_message`, deps }
}

function appWith(deps: Deps, pool: Pool) {
  const lossy: Deps = { ...deps, pool }
  return submitApp(lossy, fakeRunner(lossy))
}

const isInsert = (sql: string) => sql.includes('INSERT INTO calls')
// The COMMIT of the transaction that inserts the call. A new predicate for
// each pool: it is called for every statement, and the request's other
// transactions (the budget's) commit before the call's.
const isCommit = (): ((sql: string) => boolean) => {
  let inserted = false
  return (sql) => {
    if (isInsert(sql)) inserted = true
    return inserted && sql === 'COMMIT'
  }
}

describe('the answer to a new call\'s COMMIT is lost', () => {
  it('the commit went through and the database stays away: the agent gets the id and "not certain", and check_call later finds the call', async () => {
    const w = await world()
    const answer = await post(appWith(w.deps, lossyPool(isCommit(), 'after_commit', true)), 'alice', w.agent.key, callRequest(w.tool, SEND_ARGS))
    const text = resultText(answer)
    expect(answer.body?.result?.isError).toBe(true)
    expect(text).toContain('not certain whether the call was stored')
    expect(text).toContain('Do not send it again')
    expect(text).not.toContain('Nothing was stored')
    const id = /Call id: ([0-9a-f-]{36})/.exec(text)?.[1]
    // The call is stored, under the id the agent was given.
    const rows = await callRows(db.pool, w.agent.id)
    expect(rows.map((row) => row.id)).toEqual([id])

    // With the database back, check_call gives the receipt for it.
    const check = await post(appWith(w.deps, db.pool), 'alice', w.agent.key, callRequest('check_call', { id }))
    expect(resultText(check)).toContain('it had NOT run')
  })

  it('the commit did not go through and the database stays away: the same answer, and check_call then says it may be sent again', async () => {
    const w = await world()
    const answer = await post(appWith(w.deps, lossyPool(isCommit(), 'before_send', true)), 'alice', w.agent.key, callRequest(w.tool, SEND_ARGS))
    const text = resultText(answer)
    expect(text).toContain('not certain whether the call was stored')
    const id = /Call id: ([0-9a-f-]{36})/.exec(text)?.[1]
    expect(id).toBeDefined()
    expect(await callRows(db.pool, w.agent.id)).toEqual([])

    const check = await post(appWith(w.deps, db.pool), 'alice', w.agent.key, callRequest('check_call', { id }))
    expect(check.body?.result?.isError).toBe(true)
    expect(resultText(check)).toContain('There is no such call')
    expect(resultText(check)).toContain('If an earlier answer to this same agent key said that it was not certain')
    expect(resultText(check)).toContain('you may send it again')
  })

  it('the permission to send again is only for the agent key that got "not certain", for that id; anyone else is told to ask the user', async () => {
    const w = await world()
    const answer = await post(appWith(w.deps, lossyPool(isCommit(), 'after_commit', true)), 'alice', w.agent.key, callRequest(w.tool, SEND_ARGS))
    const text = resultText(answer)
    expect(text).toContain('with the same agent key as this request')
    expect(text).toContain('ask the user before you send the call again')
    const id = /Call id: ([0-9a-f-]{36})/.exec(text)?.[1]
    // The call is stored. The same client with another agent's key cannot see it.
    expect((await callRows(db.pool, w.agent.id)).map((row) => row.id)).toEqual([id])
    const other = await makeKeyedAgent(db.pool, 'alice', `other-${randomBytes(3).toString('hex')}`)
    const check = await post(appWith(w.deps, db.pool), 'alice', other.key, callRequest('check_call', { id }))
    const checkText = resultText(check)
    expect(checkText).toContain('There is no such call')
    expect(checkText).toContain('stored for this agent (the agent key of this request)')
    expect(checkText).toContain('In every other case this answer does not mean that you may send a call again: ask the user before you do.')
    expect(checkText).not.toContain('nothing ran')
  })

  it('the commit went through and the database answers again at once: the endpoint finds the call and holds as usual', async () => {
    const w = await world()
    const answer = await post(appWith(w.deps, lossyPool(isCommit(), 'after_commit', false)), 'alice', w.agent.key, callRequest(w.tool, SEND_ARGS))
    expect(answer.body?.result?.isError).not.toBe(true)
    expect(resultText(answer)).toContain('it had NOT run')
    expect((await callRows(db.pool, w.agent.id)).length).toBe(1)
  })

  it('the commit did not go through and the database answers again at once: it is certain that nothing was stored', async () => {
    const w = await world()
    const answer = await post(appWith(w.deps, lossyPool(isCommit(), 'before_send', false)), 'alice', w.agent.key, callRequest(w.tool, SEND_ARGS))
    expect(resultText(answer)).toContain('Nothing was stored and nothing ran')
    expect(await callRows(db.pool, w.agent.id)).toEqual([])
  })

  it('an error before the COMMIT was sent: "nothing was stored", and no call', async () => {
    const w = await world()
    const answer = await post(appWith(w.deps, lossyPool(isInsert, 'before_send', true)), 'alice', w.agent.key, callRequest(w.tool, SEND_ARGS))
    expect(resultText(answer)).toContain('Nothing was stored and nothing ran')
    expect(resultText(answer)).not.toContain('Call id')
    expect(await callRows(db.pool, w.agent.id)).toEqual([])
  })
})

describe('the connection is really lost during the COMMIT of a new call', () => {
  it('the process goes on, and with the database away the agent gets the id and "not certain"; check_call settles it later', async () => {
    const w = await world()
    const name = new URL(db.url).pathname.slice(1)
    const adminUrl = new URL(db.url)
    adminUrl.pathname = '/postgres'
    const admin = new pg.Client({ connectionString: adminUrl.toString() })
    await admin.connect()
    const uncaught: unknown[] = []
    const onUncaught = (error: unknown) => uncaught.push(error)
    process.on('uncaughtException', onUncaught)
    // Every COMMIT of an insert into calls now waits inside the COMMIT.
    const gate = await lockAtCommit(db, 'calls')
    try {
      const answering = post(appWith(w.deps, db.pool), 'alice', w.agent.key, callRequest(w.tool, SEND_ARGS))
      const pid = await waitForBackend(db.pool, `query = 'COMMIT' AND wait_event = 'advisory'`)
      // The database goes away: it takes no new connections, and the session
      // in the middle of the COMMIT ends first, then every other one of this
      // test's database.
      await admin.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS false`)
      await admin.query('SELECT pg_terminate_backend($1)', [pid])
      await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [name])
      const answer = await answering
      const text = resultText(answer)
      expect(answer.body?.result?.isError).toBe(true)
      expect(text).toContain('not certain whether the call was stored')
      expect(text).not.toContain('Nothing was stored')
      const id = /Call id: ([0-9a-f-]{36})/.exec(text)?.[1]
      expect(id).toBeDefined()
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(uncaught).toEqual([])

      // The database is back. The session ended before the commit, so the
      // call is not stored, and check_call says so with certainty.
      await admin.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS true`)
      await gate.release()
      expect(await callRows(db.pool, w.agent.id)).toEqual([])
      const check = await post(appWith(w.deps, db.pool), 'alice', w.agent.key, callRequest('check_call', { id }))
      expect(resultText(check)).toContain('There is no such call')
    } finally {
      process.off('uncaughtException', onUncaught)
      await admin.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS true`).catch(() => {})
      await gate.release().catch(() => {})
      await admin.end()
    }
  })
})
