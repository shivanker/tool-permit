import { describe, expect, it } from 'vitest'
import { newAgentKey, parseAgentKey } from './agent-key.ts'

describe('agent keys', () => {
  it('a new key has the form, and its hash is what the header gives', () => {
    const { key, hash } = newAgentKey()
    expect(key).toMatch(/^tpk_[A-Za-z0-9_-]{43}$/)
    expect(hash.length).toBe(32)
    expect(parseAgentKey(`Bearer ${key}`)?.equals(hash)).toBe(true)
  })

  it('two keys differ', () => {
    expect(newAgentKey().key).not.toBe(newAgentKey().key)
  })

  it('refuses a header that is not a key', () => {
    const { key } = newAgentKey()
    for (const header of [null, undefined, '', key, `bearer ${key}`, `Bearer  ${key}`, `Bearer ${key} `, `Bearer ${key}x`, `Bearer ${key.slice(0, -1)}`, 'Bearer tpk_', `Basic ${key}`, `Bearer ${key.replace('tpk_', 'xyz_')}`]) {
      expect(parseAgentKey(header)).toBeNull()
    }
  })
})
