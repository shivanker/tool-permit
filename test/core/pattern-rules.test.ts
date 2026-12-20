// Rules with patterns in the call store, against a real Postgres: at the
// creation of a call and again at its claim.

import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Call, approveCall, claimCall, createCall, getCall, openCallArguments } from '../../src/core/calls.ts'
import type { Deps, RuleAction } from '../../src/core/types.ts'
import { type TestApiConnection, addPatternRule, makeApiConnection } from '../helpers/api-connection.ts'
import { type TestDatabase, createTestDatabase } from '../helpers/db.ts'
import { grant, makeAgent, makeProfiles, policyChange, setRule, testDeps } from './fixtures.ts'

let db: TestDatabase
let deps: Deps

beforeAll(async () => {
  db = await createTestDatabase()
  deps = testDeps(db)
  await makeProfiles(db.pool)
})
afterAll(async () => {
  await db.drop()
})

interface World {
  agentId: string
  connection: TestApiConnection
}

async function world(): Promise<World> {
  const suffix = randomBytes(3).toString('hex')
  const agentId = await makeAgent(db.pool, 'alice', `bot-${suffix}`)
  const connection = await makeApiConnection(db.pool, 'alice', `github-${suffix}`, 'github')
  await grant(db.pool, 'alice', agentId, connection.id)
  return { agentId, connection }
}

const ISSUE = { method: 'POST', path: '/repos/o/r/issues', json: { title: 'x' } }
const ISSUES = { method: 'POST', path: '/repos/[^/]+/[^/]+/issues' }

async function create(w: World, args: unknown = ISSUE): Promise<Call> {
  const created = await createCall(deps, { profile: 'alice', agentId: w.agentId, connectionId: w.connection.id, tool: 'request', arguments: args })
  if (!created.ok) throw new Error(`${created.reason} ${created.detail}`)
  return created.call
}

describe('guarantee 35: a rule with patterns decides a call when it is made', () => {
  it.each([
    ['allow', 'approved'],
    ['ask', 'pending'],
    ['deny', 'denied'],
  ] as [RuleAction, string][])('%s makes the call %s, and a request it does not match goes by the plain rule', async (action, status) => {
    const w = await world()
    const other: RuleAction = action === 'ask' ? 'allow' : 'ask'
    await setRule(db.pool, 'alice', { connectionId: w.connection.id, action: other })
    await addPatternRule(db.pool, 'alice', { connectionId: w.connection.id, match: ISSUES, action })
    expect(await create(w)).toMatchObject({ status, ruleAction: action })
    expect((await create(w, { method: 'GET', path: '/user' })).ruleAction).toBe(other)
  })

  it('it sees the normalised request, whatever spelling the agent chose', async () => {
    const w = await world()
    await addPatternRule(db.pool, 'alice', { connectionId: w.connection.id, match: { path: '/graphql', body: '.*deleteRef.*' }, action: 'deny' })
    const body = '{"query":"mutation{d\\u0065leteRef}"}'
    const call = await create(w, { method: 'POST', path: '/%67raphql', headers: { 'Content-Type': 'application/json' }, body })
    expect(call.status).toBe('denied')
    expect(call.sealed.args).toBeNull()
  })

  it('a stored rule that cannot be read refuses the call, and is not skipped', async () => {
    const w = await world()
    await setRule(db.pool, 'alice', { connectionId: w.connection.id, action: 'allow' })
    await addPatternRule(db.pool, 'alice', { connectionId: w.connection.id, match: { path: '(?=x)' }, action: 'deny' })
    await expect(create(w)).rejects.toThrow('a stored rule cannot be read')
  })
})

describe('guarantee 41: a rule changed between the approval and the run fails the call', () => {
  /** A call that the owner approved while `before` (if any) was the rule with patterns. */
  async function approvedCall(before?: RuleAction): Promise<{ w: World; call: Call; ruleId: string | null }> {
    const w = await world()
    const ruleId = before === undefined ? null : await addPatternRule(db.pool, 'alice', { connectionId: w.connection.id, match: ISSUES, action: before })
    const call = await create(w)
    if (call.status === 'pending') expect((await approveCall(deps, 'alice', call.id, call.bindingHash.toString('hex'))).ok).toBe(true)
    return { w, call, ruleId }
  }
  async function expectRecheckFails(call: Call): Promise<void> {
    expect(await claimCall(deps, 'alice', call.id)).toEqual({ kind: 'failed', error: 'recheck:rule' })
    expect(await getCall(deps, 'alice', call.id)).toMatchObject({ status: 'failed', error: 'recheck:rule', dispatchedAt: null })
  }

  it('unchanged: the claim hands over the normalised request', async () => {
    const { call } = await approvedCall('ask')
    const claim = await claimCall(deps, 'alice', call.id)
    expect(claim).toMatchObject({
      kind: 'claimed',
      run: {
        connectionKind: 'github',
        tool: 'request',
        arguments: {
          method: 'POST',
          host: 'api.github.com',
          path: '/repos/o/r/issues',
          query: '',
          headers: { 'content-type': 'application/json' },
          body: '{"title":"x"}',
        },
      },
    })
    if (claim.kind === 'claimed') expect(openCallArguments(deps.config.historyKey, call)).toEqual(claim.run.arguments)
  })

  it.each(['deny', 'allow'] as const)('a rule that says %s was added', async (action) => {
    const { w, call } = await approvedCall()
    await addPatternRule(db.pool, 'alice', { connectionId: w.connection.id, match: ISSUES, action })
    await expectRecheckFails(call)
  })

  it('the action of the rule changed', async () => {
    const { call, ruleId } = await approvedCall('allow')
    await policyChange(db.pool, 'alice', `UPDATE rules SET action = 'deny' WHERE id = $1`, [ruleId])
    await expectRecheckFails(call)
  })

  it('the patterns of the rule changed, so that it no longer matches', async () => {
    const { call, ruleId } = await approvedCall('allow')
    await policyChange(db.pool, 'alice', 'UPDATE rules SET match = $2 WHERE id = $1', [ruleId, JSON.stringify({ method: 'GET' })])
    await expectRecheckFails(call)
  })

  it('the rule was deleted', async () => {
    const { call, ruleId } = await approvedCall('allow')
    await policyChange(db.pool, 'alice', 'DELETE FROM rules WHERE id = $1', [ruleId])
    await expectRecheckFails(call)
  })

  it('a change that does not change the answer lets the call run', async () => {
    const { w, call } = await approvedCall('ask')
    await addPatternRule(db.pool, 'alice', { connectionId: w.connection.id, match: { method: 'DELETE' }, action: 'deny' })
    await addPatternRule(db.pool, 'alice', { connectionId: w.connection.id, match: ISSUES, action: 'allow' })
    expect((await claimCall(deps, 'alice', call.id)).kind).toBe('claimed')
  })
})
