import { describe, expect, it } from 'vitest'
import { agentKeyHash, bearerKeyHash, newAgentKey } from './agent-key.ts'
import { sha256 } from './hash.ts'

describe('agent keys', () => {
  it('a new key is tpk_ and 43 base64url characters, and its hash is the SHA-256 of the whole key', () => {
    const { key, hash } = newAgentKey()
    expect(key).toMatch(/^tpk_[A-Za-z0-9_-]{43}$/)
    expect(hash.equals(sha256(key))).toBe(true)
    expect(agentKeyHash(key)?.equals(hash)).toBe(true)
  })

  it('two new keys differ', () => {
    expect(newAgentKey().key).not.toBe(newAgentKey().key)
  })

  it('text of another form has no hash', () => {
    const { key } = newAgentKey()
    for (const bad of ['', 'tpk_', key.slice(0, -1), `${key}A`, key.replace('tpk_', 'tpx_'), `${key.slice(0, -1)}=`, ` ${key}`, `${key}\n`]) {
      expect(agentKeyHash(bad)).toBeNull()
    }
  })

  it('reads only "Bearer <key>" from the Authorization header', () => {
    const { key, hash } = newAgentKey()
    expect(bearerKeyHash(`Bearer ${key}`)?.equals(hash)).toBe(true)
    for (const bad of [undefined, null, '', key, `bearer ${key}`, `Bearer  ${key}`, `Basic ${key}`, `Bearer ${key} x`]) {
      expect(bearerKeyHash(bad)).toBeNull()
    }
  })
})
