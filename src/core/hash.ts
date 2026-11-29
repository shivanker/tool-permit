// The hashes that bind an approval to what the owner saw.
//
// Every hash is SHA-256 over canonical JSON (RFC 8785, from the `canonicalize`
// package): keys sorted, no spaces, one way to write each number and string.
// So two values that mean the same JSON hash the same, whatever order the
// keys came in. See docs/design.md, "Columns of calls".

import { createHash } from 'node:crypto'
import canonicalize from 'canonicalize'

/**
 * The canonical JSON text of a value (RFC 8785). Throws for a value that has
 * no JSON form (undefined, NaN, Infinity, a lone surrogate, a cycle).
 */
export function canonicalJson(value: unknown): string {
  const text = canonicalize(value)
  if (text === undefined) throw new TypeError('the value has no JSON form')
  return text
}

/** SHA-256 of a text (as UTF-8) or of bytes. 32 bytes. */
export function sha256(data: string | Buffer): Buffer {
  return createHash('sha256').update(data).digest()
}

/** The hash of a call's arguments: SHA-256 over their canonical JSON. */
export function argsHash(args: unknown): Buffer {
  return sha256(canonicalJson(args))
}

/** A tool definition as a tool server lists it in tools/list. Other fields are ignored. */
export interface ToolDefinition {
  name: string
  description?: string | undefined
  inputSchema?: unknown
  annotations?: unknown
}

/**
 * The hash of a tool server's definition of a tool: SHA-256 over the canonical
 * JSON of its name, description, input schema and annotations, as fetched. A
 * missing field counts as null, so a definition that drops a field changes
 * the hash only if the field had a value.
 */
export function toolDefinitionHash(definition: ToolDefinition): Buffer {
  return sha256(
    canonicalJson({
      name: definition.name,
      description: definition.description ?? null,
      inputSchema: definition.inputSchema ?? null,
      annotations: definition.annotations ?? null,
    }),
  )
}

/** What the binding hash covers. Hashes are the raw 32 bytes. */
export interface BindingInput {
  profile: string
  connectionId: string
  connectionUrl: string
  accountSub: string
  /** The tool's name at the tool server. */
  tool: string
  toolHash: Buffer
  argsHash: Buffer
}

/**
 * The binding hash of a call: SHA-256 over the canonical JSON of
 * `{ v: 1, profile, connection_id, connection_url, account_sub, tool, tool_hash, args_hash }`,
 * with the two hashes as lowercase hex. The owner's screen shows it and the
 * approval must name it; the claim computes it again from current data.
 */
export function bindingHash(input: BindingInput): Buffer {
  return sha256(
    canonicalJson({
      v: 1,
      profile: input.profile,
      connection_id: input.connectionId,
      connection_url: input.connectionUrl,
      account_sub: input.accountSub,
      tool: input.tool,
      tool_hash: input.toolHash.toString('hex'),
      args_hash: input.argsHash.toString('hex'),
    }),
  )
}

/**
 * One entry of `connections.tools`, the tool server's tool list as last
 * fetched. The execute module writes it; `hash` is toolDefinitionHash() of
 * `definition`, as lowercase hex.
 */
export interface CachedTool {
  name: string
  hash: string
  definition: unknown
}

/**
 * The cached hash of one tool from `connections.tools`, or null if the tool
 * is not there or the entry is not well formed. Null means "no such tool":
 * a caller must refuse, never guess.
 *
 * The stored hash is not taken on trust: it must be the hash of the stored
 * definition, and the definition must carry the same name. So an entry whose
 * definition was replaced while its hash stayed reads as "no such tool".
 */
export function cachedToolHash(tools: unknown, name: string): Buffer | null {
  if (!Array.isArray(tools)) return null
  const matches = tools.filter(
    (entry): entry is CachedTool =>
      typeof entry === 'object' && entry !== null && (entry as { name?: unknown }).name === name,
  )
  // Two entries with one name would make the hash ambiguous.
  if (matches.length !== 1) return null
  const { hash, definition } = matches[0] as { hash?: unknown; definition?: unknown }
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return null
  if (typeof definition !== 'object' || definition === null || (definition as { name?: unknown }).name !== name) return null
  let computed: Buffer
  try {
    computed = toolDefinitionHash(definition as ToolDefinition)
  } catch {
    return null
  }
  const stored = Buffer.from(hash, 'hex')
  return computed.equals(stored) ? stored : null
}

/** Reads a hash that a client sent as lowercase hex. Null if it is not 64 hex characters. */
export function parseHexHash(text: unknown): Buffer | null {
  if (typeof text !== 'string' || !/^[0-9a-f]{64}$/.test(text)) return null
  return Buffer.from(text, 'hex')
}
