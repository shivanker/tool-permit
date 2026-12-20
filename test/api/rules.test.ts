// Rules with patterns through the API: add, change, delete, what is refused,
// and the limits. The rules without patterns are in connections.test.ts, and
// how rules resolve is in src/core/rules.test.ts.

import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { Connection, ConnectionList, Rule, RuleList } from '../../src/decide/api-types.ts'
import { MAX_PATTERN_RULES, MAX_RULES } from '../../src/decide/routes/rules.ts'
import { makeAgent, makeConnection } from '../core/fixtures.ts'
import { addPatternRule, makeApiConnection } from '../helpers/api-connection.ts'
import { json, policyVersion, snapshot, uniqueName, useApiFixture } from './fixture.ts'

const f = useApiFixture()

const alice = () => f.alice.browser
const github = () => makeApiConnection(f.db.pool, 'alice', uniqueName('github'), 'github')
const put = (body: unknown) => alice().request('PUT', '/api/rules', { body })
const change = (id: string, body: unknown) => alice().request('PUT', `/api/rules/${id}`, { body })
const rules = async () => (await json<RuleList>(await alice().request('GET', '/api/rules'))).rules

const ISSUES = { method: 'POST', path: '/repos/[^/]+/[^/]+/issues' }
const ruleFor = (connectionId: string, more: object = {}) => ({
  agentId: null,
  connectionId,
  tool: 'request',
  match: ISSUES,
  action: 'allow',
  note: 'Open issues.',
  ...more,
})

describe('adding a rule with patterns', () => {
  it('each PUT adds a rule, for all agents or for one, next to the rule without patterns', async () => {
    const connection = await github()
    const agentId = await makeAgent(f.db.pool, 'alice', uniqueName('agent'))
    const version = await policyVersion(f, 'alice')

    const plain = await json<Rule>(await put(ruleFor(connection.id, { match: null, action: 'ask', note: null })))
    const bodies = [ruleFor(connection.id), ruleFor(connection.id), ruleFor(connection.id, { agentId, match: { body: '.*' }, action: 'deny', note: null })]
    const added: Rule[] = []
    for (const body of bodies) {
      const response = await put(body)
      expect(response.status).toBe(200)
      added.push(await json<Rule>(response))
    }
    expect(added).toEqual(bodies.map((body) => ({ id: expect.any(String), ...body })))
    expect((await rules()).filter((rule) => rule.connectionId === connection.id)).toEqual([plain, ...added])
    expect(await policyVersion(f, 'alice')).toBe(version + 4)
  })

  it('a rule with patterns is not what the connection shows as the rule of its tool', async () => {
    const connection = await github()
    await put(ruleFor(connection.id, { match: { method: 'GET' }, action: 'deny' }))
    const shown = (await json<ConnectionList>(await alice().request('GET', '/api/connections'))).connections.find(
      (item) => item.id === connection.id,
    ) as Connection
    expect(shown.tools.map((tool) => [tool.name, tool.action])).toEqual([['request', 'ask']])
  })

  it('guarantee 36: a pattern that RE2 refuses is not saved, and the answer names its part', async () => {
    const connection = await github()
    const rule = await json<Rule>(await put(ruleFor(connection.id)))
    const before = await snapshot(f)
    const refused: [unknown, string][] = [
      [{ path: '/repos/(' }, 'match.path: '],
      [{ method: 'GET', body: '(?=x)' }, 'match.body: '],
      [{ query: 'x'.repeat(513) }, 'match.query: '],
      [{ host: 5 }, 'match.host: '],
      [{ port: '443' }, 'match: '],
      [{}, 'match: '],
    ]
    for (const [match, named] of refused) {
      for (const response of [await put(ruleFor(connection.id, { match })), await change(rule.id, { match, action: 'allow', note: null })]) {
        expect({ named, status: response.status }).toEqual({ named, status: 400 })
        const answer = await json<{ error: string; code: string }>(response)
        expect(answer.code).toBe('invalid_match')
        expect(answer.error.startsWith(named)).toBe(true)
      }
    }
    expect(await snapshot(f)).toEqual(before)
  })

  it('refuses patterns on a gmail connection, on another tool and without a connection or a tool', async () => {
    const connection = await github()
    const gmail = await makeConnection(f.db.pool, f.deps, 'alice', uniqueName('gmail'))
    const before = await snapshot(f)
    const cases: [object, string][] = [
      [{ connectionId: gmail.id }, 'unknown_tool'],
      [{ connectionId: gmail.id, tool: 'send_message' }, 'match_needs_request'],
      [{ tool: null }, 'match_needs_request'],
      [{ connectionId: null, tool: null }, 'match_needs_request'],
      [{ connectionId: null }, 'tool_needs_connection'],
      [{ agentId: randomUUID() }, 'unknown_agent'],
      [{ connectionId: randomUUID() }, 'unknown_connection'],
    ]
    for (const [more, code] of cases) {
      const response = await put(ruleFor(connection.id, more))
      expect({ more, status: response.status, code: (await json(response)).code }).toEqual({ more, status: 400, code })
    }
    expect(await snapshot(f)).toEqual(before)
  })

  it('a body without match or note, or with a note over 200 characters, is refused: nothing is left to a default', async () => {
    const connection = await github()
    const before = await snapshot(f)
    const { match: _match, ...noMatch } = ruleFor(connection.id)
    const { note: _note, ...noNote } = ruleFor(connection.id)
    for (const body of [noMatch, noNote, ruleFor(connection.id, { note: 'x'.repeat(201) }), ruleFor(connection.id, { match: [] })]) {
      const response = await put(body)
      expect(response.status).toBe(400)
      expect((await json(response)).code).toBe('invalid_body')
    }
    expect(await snapshot(f)).toEqual(before)
    expect((await put(ruleFor(connection.id, { note: 'x'.repeat(200) }))).status).toBe(200)
  })
})

describe('changing and deleting a rule', () => {
  it('PUT /rules/:id changes the action, the patterns and the note, and nothing else', async () => {
    const connection = await github()
    const agentId = await makeAgent(f.db.pool, 'alice', uniqueName('agent'))
    const rule = await json<Rule>(await put(ruleFor(connection.id, { agentId })))
    const version = await policyVersion(f, 'alice')
    const body = { action: 'deny', match: { path: '/user/keys', query: '' }, note: null }
    const response = await change(rule.id, body)
    expect(response.status).toBe(200)
    expect(await json(response)).toEqual({ ...rule, ...body })
    expect((await rules()).find((item) => item.id === rule.id)).toEqual({ ...rule, ...body })
    expect(await policyVersion(f, 'alice')).toBe(version + 1)

    expect((await alice().request('DELETE', `/api/rules/${rule.id}`, { body: {} })).status).toBe(200)
    expect((await change(rule.id, body)).status).toBe(404)
  })

  it('a rule cannot lose its patterns or get its first ones: it would then be about other requests', async () => {
    const connection = await github()
    const patterns = await json<Rule>(await put(ruleFor(connection.id)))
    const plain = await json<Rule>(await put(ruleFor(connection.id, { match: null })))
    const before = await snapshot(f)
    for (const [id, match] of [[patterns.id, null], [plain.id, ISSUES]] as const) {
      const response = await change(id, { action: 'allow', match, note: null })
      expect(response.status).toBe(400)
      expect((await json(response)).code).toBe('match_added_or_removed')
    }
    expect(await snapshot(f)).toEqual(before)
    const renamed = await json<Rule>(await change(plain.id, { action: 'deny', match: null, note: 'Off.' }))
    expect(renamed).toEqual({ ...plain, action: 'deny', note: 'Off.' })
  })
})

describe('the limits', () => {
  it(`a connection has at most ${MAX_PATTERN_RULES} rules with patterns, and a profile at most ${MAX_RULES} rules`, async () => {
    const start = (await rules()).length
    const full = await github()
    const second = await github()
    const fill = (connectionId: string, count: number) =>
      Promise.all(Array.from({ length: count }, () => addPatternRule(f.db.pool, 'alice', { connectionId, match: ISSUES, action: 'deny' })))
    const refused = async (connectionId: string, more = {}) => {
      const before = await snapshot(f)
      const response = await put(ruleFor(connectionId, more))
      expect(response.status).toBe(409)
      expect((await json(response)).code).toBe('too_many_rules')
      expect(await snapshot(f)).toEqual(before)
    }

    await fill(full.id, MAX_PATTERN_RULES - 1)
    expect((await put(ruleFor(full.id))).status).toBe(200)
    await refused(full.id)
    // The rule without patterns does not count there, and other connections have room.
    expect((await put(ruleFor(full.id, { match: null }))).status).toBe(200)
    expect((await put(ruleFor(second.id))).status).toBe(200)

    let left = MAX_RULES - start - MAX_PATTERN_RULES - 2
    while (left > 0) {
      const count = Math.min(left, MAX_PATTERN_RULES)
      await fill((await github()).id, count)
      left -= count
    }
    expect((await rules()).length).toBe(MAX_RULES)
    await refused(second.id)
    await refused(second.id, { match: null })
    // At the limit, a rule that is there can still be changed.
    expect((await put(ruleFor(full.id, { match: null, action: 'deny' }))).status).toBe(200)
  })
})
