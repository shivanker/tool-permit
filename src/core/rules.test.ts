import { describe, expect, it } from 'vitest'
import { type Rule, resolveRule } from './rules.ts'

const target = { agentId: 'agent-1', connectionId: 'conn-1', tool: 'send_message' }
const rule = (agentId: string | null, connectionId: string | null, tool: string | null, action: Rule['action']): Rule => ({
  agentId,
  connectionId,
  tool,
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
