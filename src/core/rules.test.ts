import { describe, expect, it } from 'vitest'
import type { Match } from './patterns.ts'
import type { NormalisedRequest } from './request.ts'
import { type Rule, resolveRule } from './rules.ts'

const target = { agentId: 'agent-1', connectionId: 'conn-1', tool: 'send_message' }
const rule = (agentId: string | null, connectionId: string | null, tool: string | null, action: Rule['action']): Rule => ({
  agentId,
  connectionId,
  tool,
  match: null,
  action,
})

describe('resolveRule', () => {
  it('with no rule the answer is ask', () => {
    expect(resolveRule([], target)).toBe('ask')
  })

  it('with no matching rule the answer is ask', () => {
    expect(resolveRule([rule('agent-2', null, null, 'allow'), rule(null, 'conn-2', null, 'deny')], target)).toBe('ask')
    expect(resolveRule([rule(null, 'conn-1', 'other_tool', 'allow')], target)).toBe('ask')
  })

  it('a rule with all fields null matches every call', () => {
    expect(resolveRule([rule(null, null, null, 'allow')], target)).toBe('allow')
    expect(resolveRule([rule(null, null, null, 'deny')], target)).toBe('deny')
  })

  it('a rule with more non-null fields wins over a looser one, whatever their actions', () => {
    // 1 field beats 0.
    expect(resolveRule([rule(null, null, null, 'deny'), rule('agent-1', null, null, 'allow')], target)).toBe('allow')
    expect(resolveRule([rule(null, null, null, 'allow'), rule(null, 'conn-1', null, 'deny')], target)).toBe('deny')
    // 2 fields beat 1.
    expect(resolveRule([rule('agent-1', null, null, 'deny'), rule(null, 'conn-1', 'send_message', 'allow')], target)).toBe('allow')
    expect(resolveRule([rule(null, 'conn-1', null, 'allow'), rule('agent-1', 'conn-1', null, 'ask')], target)).toBe('ask')
    // 3 fields beat 2.
    expect(resolveRule([rule('agent-1', 'conn-1', null, 'allow'), rule('agent-1', 'conn-1', 'send_message', 'deny')], target)).toBe('deny')
    expect(resolveRule([rule(null, 'conn-1', 'send_message', 'deny'), rule('agent-1', 'conn-1', 'send_message', 'allow')], target)).toBe('allow')
  })

  it('a tie goes to the stricter rule: deny before ask before allow', () => {
    // Agent-only and connection-only are both one field.
    expect(resolveRule([rule('agent-1', null, null, 'allow'), rule(null, 'conn-1', null, 'deny')], target)).toBe('deny')
    expect(resolveRule([rule('agent-1', null, null, 'allow'), rule(null, 'conn-1', null, 'ask')], target)).toBe('ask')
    expect(resolveRule([rule('agent-1', null, null, 'ask'), rule(null, 'conn-1', null, 'deny')], target)).toBe('deny')
    // Agent and connection against connection and tool: both two fields.
    expect(resolveRule([rule(null, 'conn-1', 'send_message', 'allow'), rule('agent-1', 'conn-1', null, 'deny')], target)).toBe('deny')
  })

  it('the order of the list does not matter', () => {
    const rules = [rule('agent-1', null, null, 'allow'), rule(null, 'conn-1', null, 'deny'), rule(null, null, null, 'allow')]
    expect(resolveRule(rules, target)).toBe('deny')
    expect(resolveRule([...rules].reverse(), target)).toBe('deny')
  })
})

describe('guarantee 35: rules with patterns', () => {
  const request: NormalisedRequest = { method: 'POST', host: 'api.github.com', path: '/repos/o/r/issues', query: '', headers: {}, body: '{}' }
  const call = { agentId: 'agent-1', connectionId: 'conn-1', tool: 'request', request }
  const issues = { method: 'POST', path: '/repos/o/r/issues' }
  const patterns = (action: Rule['action'], match: Match = issues, agentId: string | null = null): Rule => ({
    agentId,
    connectionId: 'conn-1',
    tool: 'request',
    match,
    action,
  })
  const plain = (action: Rule['action'], agentId: string | null = 'agent-1') => rule(agentId, 'conn-1', 'request', action)

  it('a rule with patterns wins over an ask or an allow for the whole tool, however specific that is', () => {
    expect(resolveRule([plain('ask'), patterns('allow')], call)).toBe('allow')
    expect(resolveRule([plain('allow'), patterns('ask')], call)).toBe('ask')
    expect(resolveRule([plain('allow'), patterns('deny')], call)).toBe('deny')
  })

  it('a deny for the whole tool stands, and no pattern opens it again', () => {
    expect(resolveRule([plain('deny'), patterns('allow')], call)).toBe('deny')
    expect(resolveRule([patterns('allow'), rule(null, null, null, 'deny')], call)).toBe('deny')
    // But only if the rules without patterns say deny: here a more specific one asks.
    expect(resolveRule([rule(null, null, null, 'deny'), plain('ask'), patterns('allow')], call)).toBe('allow')
  })

  it('among the rules with patterns that match, the strictest wins, whichever agent they name and in any order', () => {
    const rules = [patterns('allow', issues, 'agent-1'), patterns('ask'), patterns('deny', { path: '/repos/.*' })]
    expect(resolveRule(rules, call)).toBe('deny')
    expect(resolveRule([...rules].reverse(), call)).toBe('deny')
    expect(resolveRule(rules.slice(0, 2), call)).toBe('ask')
    expect(resolveRule(rules.slice(0, 1), call)).toBe('allow')
  })

  it('every pattern of a rule must match the whole of its value', () => {
    expect(resolveRule([patterns('allow', { path: '/repos/o/r' })], call)).toBe('ask')
    expect(resolveRule([patterns('allow', { path: 'issues' })], call)).toBe('ask')
    expect(resolveRule([patterns('allow', { ...issues, method: 'GET' })], call)).toBe('ask')
  })

  it('with no match the plain rules decide, then ask', () => {
    const other = patterns('deny', { path: '/other' })
    expect(resolveRule([other, plain('allow')], call)).toBe('allow')
    expect(resolveRule([other], call)).toBe('ask')
  })

  it('a rule of another agent, connection or tool does not count', () => {
    for (const change of [{ agentId: 'agent-2' }, { connectionId: 'conn-2' }, { tool: 'other' }]) {
      expect(resolveRule([{ ...patterns('deny'), ...change }, plain('allow')], call)).toBe('allow')
    }
  })

  it('without a request only the rules without patterns count', () => {
    const { request: _request, ...listed } = call
    expect(resolveRule([patterns('deny')], listed)).toBe('ask')
    expect(resolveRule([patterns('deny'), plain('allow')], listed)).toBe('allow')
  })
})
