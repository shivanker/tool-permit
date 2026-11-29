// A stand-in for toolDefinitionHash from src/core/hash.ts, which another piece
// of work adds. It is the same function: SHA-256 over the canonical JSON
// (RFC 8785) of the name, description, input schema and annotations, a
// missing field counting as null. When src/core/hash.ts lands, import it from
// there and delete this file.

import { createHash } from 'node:crypto'
import canonicalize from 'canonicalize'

export interface ToolDefinition {
  name: string
  description?: string | undefined
  inputSchema?: unknown
  annotations?: unknown
}

export function toolDefinitionHash(definition: ToolDefinition): Buffer {
  const text = canonicalize({
    name: definition.name,
    description: definition.description ?? null,
    inputSchema: definition.inputSchema ?? null,
    annotations: definition.annotations ?? null,
  })
  if (text === undefined) throw new TypeError('the tool definition has no JSON form')
  return createHash('sha256').update(text, 'utf8').digest()
}
