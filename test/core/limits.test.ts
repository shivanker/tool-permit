import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BUDGET_CAPACITY, takeRequest } from '../../src/core/limits.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { makeAgent, makeProfiles } from './fixtures.ts'

let db: TestDatabase

beforeAll(async () => {
  db = await createTestDatabase()
  await makeProfiles(db.pool)
})
afterAll(async () => {
  await db.drop()
})

async function takeMany(profile: string, agentId: string, count: number): Promise<number> {
  let allowed = 0
  for (let i = 0; i < count; i++) if (await takeRequest(db.pool, profile, agentId)) allowed++
  return allowed
}

describe('the request budget', () => {
  it('allows 60 requests at once and refuses the 61st', async () => {
    const agent = await makeAgent(db.pool, 'alice', 'budget-1')
    expect(await takeMany('alice', agent, BUDGET_CAPACITY)).toBe(BUDGET_CAPACITY)
    expect(await takeRequest(db.pool, 'alice', agent)).toBe(false)
  })

  it('refills at one request a second, by the database clock, up to 60', async () => {
    const agent = await makeAgent(db.pool, 'alice', 'budget-2')
    await takeMany('alice', agent, BUDGET_CAPACITY)
    expect(await takeRequest(db.pool, 'alice', agent)).toBe(false)
    // Move the bucket's time 5.5 seconds back: 5 requests are back.
    await db.pool.query(`UPDATE agents SET tokens_at = tokens_at - interval '5.5 seconds' WHERE id = $1`, [agent])
    expect(await takeMany('alice', agent, 10)).toBe(5)
    // An hour later the bucket holds 60, not 3600.
    await db.pool.query(`UPDATE agents SET tokens_at = tokens_at - interval '1 hour' WHERE id = $1`, [agent])
    expect(await takeMany('alice', agent, 100)).toBe(BUDGET_CAPACITY)
  })

  it('one agent\'s empty budget does not affect another agent', async () => {
    const one = await makeAgent(db.pool, 'alice', 'budget-3')
    const other = await makeAgent(db.pool, 'alice', 'budget-4')
    await takeMany('alice', one, BUDGET_CAPACITY + 5)
    expect(await takeRequest(db.pool, 'alice', one)).toBe(false)
    expect(await takeRequest(db.pool, 'alice', other)).toBe(true)
  })

  it('concurrent requests cannot take more than the budget', async () => {
    const agent = await makeAgent(db.pool, 'alice', 'budget-5')
    // One request left, and the refill clock set a moment ahead, so nothing
    // is refilled while the test runs: exactly one of the 40 may pass.
    await db.pool.query(`UPDATE agents SET tokens = 1, tokens_at = clock_timestamp() + interval '5 seconds' WHERE id = $1`, [agent])
    const results = await Promise.all(Array.from({ length: 40 }, () => takeRequest(db.pool, 'alice', agent)))
    expect(results.filter(Boolean).length).toBe(1)
  })

  it('refuses an agent of another profile, as if it did not exist', async () => {
    const agent = await makeAgent(db.pool, 'alice', 'budget-6')
    expect(await takeRequest(db.pool, 'bob', agent)).toBe(false)
    expect(await takeRequest(db.pool, 'alice', agent)).toBe(true)
  })
})
