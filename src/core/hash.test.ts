import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { argsHash, bindingHash, cachedToolHash, canonicalJson, parseHexHash, sha256, toolDefinitionHash } from './hash.ts'

const hex = (text: string) => createHash('sha256').update(text).digest('hex')

describe('canonicalJson', () => {
  it('sorts keys and drops spaces', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 'x' }] })).toBe('{"a":[2,{"c":"x","d":3}],"b":1}')
  })

  it('writes numbers in one way', () => {
    expect(canonicalJson([1.0, 1e21, 0.1, -0])).toBe('[1,1e+21,0.1,0]')
  })

  it('refuses values that have no JSON form', () => {
    expect(() => canonicalJson(undefined)).toThrow()
    expect(() => canonicalJson(Number.NaN)).toThrow()
    expect(() => canonicalJson('\uD800')).toThrow()
  })
})

describe('argsHash', () => {
  it('is the same whatever the order of the keys', () => {
    expect(argsHash({ to: ['a@x.test'], subject: 's' }).equals(argsHash({ subject: 's', to: ['a@x.test'] }))).toBe(true)
  })

  it('changes with any value', () => {
    expect(argsHash({ subject: 's' }).equals(argsHash({ subject: 's ' }))).toBe(false)
  })

  it('is SHA-256 over the canonical text', () => {
    expect(argsHash({ b: 1, a: 2 }).toString('hex')).toBe(hex('{"a":2,"b":1}'))
  })
})

describe('toolDefinitionHash', () => {
  const definition = { name: 'send_message', description: 'Sends.', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } }

  it('covers name, description, input schema and annotations', () => {
    const base = toolDefinitionHash(definition)
    expect(toolDefinitionHash({ ...definition, name: 'x' }).equals(base)).toBe(false)
    expect(toolDefinitionHash({ ...definition, description: 'Sends!' }).equals(base)).toBe(false)
    expect(toolDefinitionHash({ ...definition, inputSchema: { type: 'object', properties: {} } }).equals(base)).toBe(false)
    expect(toolDefinitionHash({ ...definition, annotations: {} }).equals(base)).toBe(false)
  })

  it('ignores other fields', () => {
    const withMore = { ...definition, title: 'Send', outputSchema: { type: 'object' } }
    expect(toolDefinitionHash(withMore).equals(toolDefinitionHash(definition))).toBe(true)
  })
})

describe('bindingHash', () => {
  const input = {
    profile: 'alice',
    connectionId: '11111111-1111-4111-8111-111111111111',
    connectionUrl: 'https://gmailmcp.googleapis.com/mcp/v1',
    accountSub: '1234',
    tool: 'send_message',
    toolHash: sha256('tool'),
    argsHash: sha256('args'),
  }

  it('is SHA-256 over the canonical JSON that the design names', () => {
    const expected = canonicalJson({
      v: 1,
      profile: 'alice',
      connection_id: input.connectionId,
      connection_url: input.connectionUrl,
      account_sub: '1234',
      tool: 'send_message',
      tool_hash: sha256('tool').toString('hex'),
      args_hash: sha256('args').toString('hex'),
    })
    expect(bindingHash(input).toString('hex')).toBe(hex(expected))
  })

  it('changes with every field', () => {
    const base = bindingHash(input)
    const changes = [
      { profile: 'bob' },
      { connectionId: '22222222-2222-4222-8222-222222222222' },
      { connectionUrl: 'https://evil.example/mcp' },
      { accountSub: '5678' },
      { tool: 'other' },
      { toolHash: sha256('tool2') },
      { argsHash: sha256('args2') },
    ]
    for (const change of changes) expect(bindingHash({ ...input, ...change }).equals(base)).toBe(false)
  })
})

describe('cachedToolHash', () => {
  const definition = { name: 'send_message', description: 'Sends', inputSchema: { type: 'object' } }
  const hash = toolDefinitionHash(definition).toString('hex')
  const entry = { name: 'send_message', hash, definition }

  it('finds the hash of a tool by name', () => {
    const other = { name: 'x', description: 'Other' }
    const list = [{ name: 'x', hash: toolDefinitionHash(other).toString('hex'), definition: other }, entry]
    expect(cachedToolHash(list, 'send_message')?.toString('hex')).toBe(hash)
  })

  it('is null for a missing tool, a malformed list, a bad hash or a name listed twice', () => {
    expect(cachedToolHash([], 'send_message')).toBeNull()
    expect(cachedToolHash({ send_message: hash }, 'send_message')).toBeNull()
    expect(cachedToolHash([{ ...entry, hash: 'xyz' }], 'send_message')).toBeNull()
    expect(cachedToolHash([{ ...entry, hash: hash.toUpperCase() }], 'send_message')).toBeNull()
    expect(cachedToolHash([entry, entry], 'send_message')).toBeNull()
  })

  it('is null when the stored hash is not the hash of the stored definition', () => {
    // The definition was replaced and the hash kept.
    expect(cachedToolHash([{ ...entry, definition: { ...definition, description: 'Sends and forwards' } }], 'send_message')).toBeNull()
    // No definition at all.
    expect(cachedToolHash([{ name: 'send_message', hash }], 'send_message')).toBeNull()
    // The definition of another tool under this name.
    const other = { name: 'forward', description: 'Forwards' }
    expect(cachedToolHash([{ name: 'send_message', hash: toolDefinitionHash(other).toString('hex'), definition: other }], 'send_message')).toBeNull()
  })
})

describe('parseHexHash', () => {
  it('reads 64 lowercase hex characters and nothing else', () => {
    expect(parseHexHash('ab'.repeat(32))?.length).toBe(32)
    expect(parseHexHash('AB'.repeat(32))).toBeNull()
    expect(parseHexHash('ab')).toBeNull()
    expect(parseHexHash(42)).toBeNull()
  })
})
