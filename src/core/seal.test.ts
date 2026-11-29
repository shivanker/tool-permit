import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { SealError, associatedData, open, seal } from './seal.ts'

const key = randomBytes(32)

describe('seal', () => {
  it('opens what it sealed', () => {
    const sealed = seal(key, 'a refresh token', 'secret:a:b:oauth_tokens:1')
    expect(open(key, sealed, 'secret:a:b:oauth_tokens:1').toString('utf8')).toBe('a refresh token')
  })

  it('seals the same value differently each time', () => {
    expect(seal(key, 'x', 'a').equals(seal(key, 'x', 'a'))).toBe(false)
  })

  it('does not open with another key', () => {
    const sealed = seal(key, 'x', 'a')
    expect(() => open(randomBytes(32), sealed, 'a')).toThrow(SealError)
  })

  it('does not open under the associated data of another row', () => {
    const one = associatedData.secret('alice', '11111111-1111-1111-1111-111111111111', 'oauth_tokens', 1)
    const other = associatedData.secret('alice', '22222222-2222-2222-2222-222222222222', 'oauth_tokens', 1)
    const sealed = seal(key, 'x', one)
    expect(() => open(key, sealed, other)).toThrow(SealError)
  })

  it('does not open under another generation, profile or column', () => {
    const id = '11111111-1111-1111-1111-111111111111'
    const sealed = seal(key, 'x', associatedData.secret('alice', id, 'oauth_tokens', 1))
    expect(() => open(key, sealed, associatedData.secret('alice', id, 'oauth_tokens', 2))).toThrow(SealError)
    expect(() => open(key, sealed, associatedData.secret('bob', id, 'oauth_tokens', 1))).toThrow(SealError)
    const args = seal(key, 'x', associatedData.call(id, 'args'))
    expect(() => open(key, args, associatedData.call(id, 'result'))).toThrow(SealError)
  })

  it('does not open after one bit changed', () => {
    const sealed = seal(key, 'some text', 'a')
    for (const index of [0, 5, 15, sealed.length - 1]) {
      const changed = Buffer.from(sealed)
      changed[index] = changed[index]! ^ 1
      expect(() => open(key, changed, 'a')).toThrow(SealError)
    }
  })

  it('refuses a short value and a key of the wrong size', () => {
    expect(() => open(key, Buffer.alloc(10), 'a')).toThrow(SealError)
    expect(() => seal(randomBytes(16), 'x', 'a')).toThrow(SealError)
  })
})
