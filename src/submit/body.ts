// Step 4 of a request: read the body, strictly.
//
// The body is read here and only here. The SDK later gets the value we
// parsed, never the bytes, so it cannot read the request differently from us.

import { strictParse } from '../core/strict-json.ts'

/** The largest body we read. Larger bodies are refused without reading the rest. */
export const MAX_BODY_BYTES = 256 * 1024

/**
 * How long the whole body may take to arrive. A client that stalls would
 * otherwise keep the request, and its slot in the host, open without end.
 */
export const BODY_READ_MS = 5_000

export type BodyResult =
  | { ok: true; value: unknown; bytes: number }
  | { ok: false; error: 'not_json_content_type' | 'too_large' | 'too_slow' | 'invalid_utf8' | 'invalid_json' | 'repeated_key' | 'inexact_integer' }

/**
 * Where a JSON-RPC message carries a request id: its own `id`, and the
 * request that `notifications/cancelled` names. A number there must be an
 * exact integer by its text (see strictParse); numbers elsewhere, as in
 * `_meta`, are not checked.
 */
const REQUEST_ID_PATHS = [['id'], ['params', 'requestId']] as const

/** True for `application/json`, with or without parameters such as `; charset=utf-8`. */
function isJsonContentType(header: string | null): boolean {
  if (header === null) return false
  return header.split(';')[0]?.trim().toLowerCase() === 'application/json'
}

/**
 * Reads the body of `request`: at most MAX_BODY_BYTES within `timeoutMs`, counted while reading
 * (a Content-Length can lie), valid UTF-8 (a byte order mark is kept and so
 * refused by the parser), then strictParse (one value, no repeated keys, a
 * numeric request id that is an integer by its text).
 */
/** One read from `reader`, or 'timeout' if nothing came before `deadline` (ms since the epoch). */
async function readBefore(reader: ReadableStreamDefaultReader<Uint8Array>, deadline: number) {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now()))
  })
  try {
    return await Promise.race([reader.read(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

export async function readBody(request: Request, timeoutMs = BODY_READ_MS): Promise<BodyResult> {
  if (!isJsonContentType(request.headers.get('content-type'))) return { ok: false, error: 'not_json_content_type' }

  // A declared length over the limit is refused before anything is read.
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) return { ok: false, error: 'too_large' }

  const chunks: Uint8Array[] = []
  let bytes = 0
  if (request.body !== null) {
    const deadline = Date.now() + timeoutMs
    const reader = request.body.getReader()
    for (;;) {
      const next = await readBefore(reader, deadline)
      if (next === 'timeout') {
        await reader.cancel().catch(() => {})
        return { ok: false, error: 'too_slow' }
      }
      const { done, value } = next
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_BODY_BYTES) {
        // Stop reading; the rest is never buffered.
        await reader.cancel().catch(() => {})
        return { ok: false, error: 'too_large' }
      }
      chunks.push(value)
    }
  }

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))
  } catch {
    return { ok: false, error: 'invalid_utf8' }
  }

  const parsed = strictParse(text, { exactIntegerAt: REQUEST_ID_PATHS })
  if (!parsed.ok) return { ok: false, error: parsed.error }
  return { ok: true, value: parsed.value, bytes }
}
