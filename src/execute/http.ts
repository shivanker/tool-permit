// One HTTP request, sent once. Every request of the execute module goes out
// through this, instead of Node's global fetch: those of the guarded fetch
// (fetch.ts) and those of API connections (api.ts).
//
// Why not fetch: Node's fetch follows the Fetch standard, which sends a
// request with a replayable body again, on a new connection, when the server
// answers HTTP 421; and it may retry a request whose kept-alive connection
// was closed under it. Both happen inside one fetch() call, so the second
// send would have no dispatch mark of its own and the guard would never see
// it. Here a request is written to one new connection (no agent, no
// keep-alive) and never again: whatever the server answers is handed back.
//
// This is transport glue, not protocol code: node:http does the HTTP, TLS
// and certificate checks are node:https's defaults, and the answer becomes
// the standard Response that the MCP SDK and jose expect.

import { type IncomingMessage, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'

/** A connection that stays silent this long is given up. The SDK's own timeouts are shorter. */
const IDLE_TIMEOUT_MS = 30_000

export interface OnceRequest {
  method: string
  headers: Headers
  /** Text, or null for no body. The guard turns the SDK's URLSearchParams into text. */
  body: string | null
  signal?: AbortSignal | null
  /**
   * The answer's body may have at most this many bytes, however it is sent
   * (with a length, chunked, or as an event stream). One byte more and the
   * body fails with ResponseTooLargeError, and the connection is closed.
   */
  maxBytes: number
  /**
   * The whole request, from now until the last byte of the body, must take
   * at most this long, however steadily the server trickles. After it the
   * request, or the body still being read, fails with DeadlineError.
   */
  deadlineMs: number
  /** false: a silent connection is given up only at the deadline. */
  idleTimeout?: false
}

/** An answer's body was longer than the request allowed. */
export class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`the answer is longer than ${maxBytes} bytes`)
  }
}

/** A request, with the reading of its body, took longer than its deadline. */
export class DeadlineError extends Error {
  constructor(deadlineMs: number) {
    super(`the request took longer than ${deadlineMs} ms`)
  }
}

/** Passes the body on, and fails it once more than `maxBytes` have gone through. */
function byteLimit(maxBytes: number): TransformStream<Uint8Array, Uint8Array> {
  let received = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength
      // Failing the stream also cancels its source, which closes the connection.
      if (received > maxBytes) controller.error(new ResponseTooLargeError(maxBytes))
      else controller.enqueue(chunk)
    },
  })
}

/** Filled in while the request runs, so a caller can tell an error before the connection from one after. */
export interface OnceProgress {
  /**
   * True once the connection is made (for https: the TLS handshake finished,
   * certificate checked). Before that, not a byte of the request can have
   * been written.
   */
  connected: boolean
}

/** Statuses whose answer has no body, as the Response constructor requires. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304])

export function sendOnce(url: URL, request: OnceRequest, progress: OnceProgress): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = request.signal ?? null
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const headers: Record<string, string> = {}
    request.headers.forEach((value, name) => {
      headers[name] = value
    })
    // fetch would decompress; node:http does not, so ask for no compression.
    headers['accept-encoding'] = 'identity'
    if (request.body !== null) {
      headers['content-length'] = String(Buffer.byteLength(request.body, 'utf8'))
      headers['content-type'] ??= 'text/plain;charset=UTF-8'
    }

    const secure = url.protocol === 'https:'
    // agent: false is a new connection for this request alone, closed after it.
    const outgoing = (secure ? httpsRequest : httpRequest)(url, { method: request.method, headers, agent: false })
    // The answer, once it began; until then, only the request can be ended.
    let incomingMessage: IncomingMessage | null = null

    // Ends the request, or the body still being read: an abort by the
    // caller (the SDK's timeout, or the guard being closed) or the deadline.
    const end = (error: Error) => {
      outgoing.destroy(error)
      incomingMessage?.destroy(error)
    }
    const onAbort = () => end(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const deadline = setTimeout(() => end(new DeadlineError(request.deadlineMs)), request.deadlineMs)
    const done = () => {
      clearTimeout(deadline)
      signal?.removeEventListener('abort', onAbort)
    }

    outgoing.on('socket', (socket) => {
      socket.once(secure ? 'secureConnect' : 'connect', () => {
        progress.connected = true
      })
    })
    if (request.idleTimeout !== false) {
      outgoing.setTimeout(IDLE_TIMEOUT_MS, () => {
        outgoing.destroy(Object.assign(new Error('the connection was idle too long'), { code: 'ETIMEDOUT' }))
      })
    }
    outgoing.on('error', (error) => {
      done()
      reject(error)
    })
    // Node closes a request answered with a 101 that nobody asked for without
    // an error and without a response: that must not leave the caller waiting.
    outgoing.on('close', () => {
      if (incomingMessage !== null) return
      done()
      reject(new Error('the connection was closed without an answer'))
    })
    outgoing.on('response', (incoming: IncomingMessage) => {
      incomingMessage = incoming
      // The deadline and the abort stay armed until the body is read or broken.
      incoming.on('close', done)
      const status = incoming.statusCode ?? 0
      const responseHeaders = new Headers()
      try {
        for (let index = 0; index + 1 < incoming.rawHeaders.length; index += 2) {
          responseHeaders.append(incoming.rawHeaders[index]!, incoming.rawHeaders[index + 1]!)
        }
        let body: ReadableStream<Uint8Array> | null = null
        if (NULL_BODY_STATUSES.has(status) || request.method === 'HEAD') incoming.resume()
        else body = (Readable.toWeb(incoming) as ReadableStream<Uint8Array>).pipeThrough(byteLimit(request.maxBytes))
        // Throws for a status outside 200-599: that answer is not something we read.
        resolve(new Response(body, { status, statusText: incoming.statusMessage ?? '', headers: responseHeaders }))
      } catch (error) {
        incoming.destroy()
        reject(error)
      }
    })
    outgoing.end(request.body ?? undefined)
  })
}
