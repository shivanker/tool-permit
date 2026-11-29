// The guarded fetch against real sockets on 127.0.0.1: a request is sent
// once, and "never connected" is recognised by the guard itself, not assumed.

import { createServer, type Server } from 'node:net'
import { afterEach, describe, expect, test } from 'vitest'
import { AnswerRefusedError, type Attempt, createGuardedFetch, NotSentError } from '../../src/execute/fetch.ts'
import { googleEndpoints } from '../../src/execute/google.ts'
import { DeadlineError, ResponseTooLargeError, sendOnce } from '../../src/execute/http.ts'
import { startSelfSignedTlsServer } from './tls-server.ts'

const servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve))
})

const listen = async (onConnection: (socket: import('node:net').Socket) => void): Promise<number> => {
  const server = createServer(onConnection)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as { port: number }).port
}

/** A port that nothing listens on. */
const closedPort = async (): Promise<number> => {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  await new Promise((resolve) => server.close(resolve))
  return port
}

const toolCall = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: {} } })

function guardFor(port: number) {
  const base = `http://127.0.0.1:${port}`
  const attempts: Attempt[] = []
  const guard = createGuardedFetch({
    connectionUrl: `${base}/mcp/v1`,
    endpoints: googleEndpoints(base),
    beforeSend: async () => true,
    onAttempt: (attempt) => attempts.push(attempt),
  })
  const send = () => guard.fetch(`${base}/mcp/v1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: toolCall })
  return { attempts, send }
}

describe('the guard recognises a connection that was never made', () => {
  test('a refused connection on a closed local port: not sent', async () => {
    const { attempts, send } = guardFor(await closedPort())
    const error = await send().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(NotSentError)
    expect((error as NotSentError).reason).toBe('connect_failed')
    expect(attempts.map((attempt) => attempt.state)).toEqual(['not_sent'])
  })

  test('a connection that was made and then reset: maybe sent, not "not sent"', async () => {
    const received: string[] = []
    const port = await listen((socket) => {
      socket.on('data', (chunk) => {
        received.push(chunk.toString('utf8'))
        socket.resetAndDestroy()
      })
    })
    const { attempts, send } = guardFor(port)
    const error = await send().catch((caught: unknown) => caught)
    expect(error).not.toBeInstanceOf(NotSentError)
    expect(attempts.map((attempt) => attempt.state)).toEqual(['error'])
    expect(received.join('')).toContain('tools/call')
  })
})

describe('a request is sent once', () => {
  test('HTTP 421 comes back to the caller, and the server sees one request', async () => {
    let requests = 0
    const port = await listen((socket) => {
      socket.on('data', () => {
        requests += 1
        socket.end('HTTP/1.1 421 Misdirected Request\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}')
      })
    })
    const { attempts, send } = guardFor(port)
    const response = await send()
    expect(response.status).toBe(421)
    await response.text()
    expect(requests).toBe(1)
    expect(attempts.map((attempt) => [attempt.state, attempt.status])).toEqual([['answered', 421]])
  })
})

/** A server that answers with the headers and then a byte every 50 ms, never ending. Records when the client went away. */
async function trickling() {
  const state = { closed: false }
  const port = await listen((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n')
      const timer = setInterval(() => socket.write('1\r\n:\r\n'), 50)
      socket.on('close', () => {
        clearInterval(timer)
        state.closed = true
      })
      socket.on('error', () => {})
    })
  })
  return { port, state }
}

const waitUntil = async (condition: () => boolean) => {
  for (let tries = 0; tries < 100 && !condition(); tries++) await new Promise((resolve) => setTimeout(resolve, 20))
  return condition()
}

describe('limits on an answer', () => {
  test('the deadline covers the body: an answer that trickles fails at the deadline, not at the idle timeout', async () => {
    const { port, state } = await trickling()
    const progress = { connected: false }
    const started = Date.now()
    const response = await sendOnce(
      new URL(`http://127.0.0.1:${port}/mcp/v1`),
      { method: 'GET', headers: new Headers(), body: null, maxBytes: 1024 * 1024, deadlineMs: 400 },
      progress,
    )
    const error = await response.text().catch((caught: unknown) => caught)
    expect(chainHas(error, DeadlineError)).toBe(true)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(await waitUntil(() => state.closed)).toBe(true)
  })

  test('a chunked answer longer than the limit fails, and the connection is closed', async () => {
    const state = { closed: false }
    const port = await listen((socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n')
        const chunk = 'x'.repeat(16 * 1024)
        const timer = setInterval(() => socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`), 5)
        socket.on('close', () => {
          clearInterval(timer)
          state.closed = true
        })
        socket.on('error', () => {})
      })
    })
    const response = await sendOnce(
      new URL(`http://127.0.0.1:${port}/mcp/v1`),
      { method: 'GET', headers: new Headers(), body: null, maxBytes: 64 * 1024, deadlineMs: 5_000 },
      { connected: false },
    )
    const error = await response.arrayBuffer().catch((caught: unknown) => caught)
    expect(chainHas(error, ResponseTooLargeError)).toBe(true)
    expect(await waitUntil(() => state.closed)).toBe(true)
  })

  test('close() ends a request whose answer is still being read', async () => {
    const { port, state } = await trickling()
    const base = `http://127.0.0.1:${port}`
    const guard = createGuardedFetch({ connectionUrl: `${base}/mcp/v1`, endpoints: googleEndpoints(base) })
    // The guard reads an MCP answer whole before fetch() returns, so the
    // answer is still being read while fetch() is pending.
    let answered = false
    const reading = guard
      .fetch(`${base}/mcp/v1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
      .then(
        () => (answered = true),
        (caught: unknown) => caught,
      )
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(answered).toBe(false)
    guard.close()
    const started = Date.now()
    expect(await reading).toBeInstanceOf(Error)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(await waitUntil(() => state.closed)).toBe(true)
  })
})

/** A server that answers every request with these raw bytes (headers and body) and closes the connection. */
async function answering(raw: string | Buffer) {
  return listen((socket) => {
    socket.once('data', () => socket.end(raw))
    socket.on('error', () => {})
  })
}

const http = (status: string, type: string, body: string | Buffer) =>
  Buffer.concat([
    Buffer.from(`HTTP/1.1 ${status}\r\ncontent-type: ${type}\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n`),
    Buffer.isBuffer(body) ? body : Buffer.from(body),
  ])

const listRequest = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })

function listGuard(port: number, budget?: { maxBytes: number; deadlineMs: number }) {
  const base = `http://127.0.0.1:${port}`
  const guard = createGuardedFetch({ connectionUrl: `${base}/mcp/v1`, endpoints: googleEndpoints(base), ...(budget ? { budget } : {}) })
  const list = () => guard.fetch(`${base}/mcp/v1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: listRequest })
  return { guard, list }
}

describe('the SDK sees only a complete, verified answer of the MCP endpoint', () => {
  const answer = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } })

  test('a verified answer is handed on as the same bytes, with the content type that was checked', async () => {
    const body = `: hello\r\nevent: message\r\ndata: ${answer}\r\n\r\n`
    const { list } = listGuard(await answering(http('200 OK', 'Text/Event-Stream; charset=utf-8', body)))
    const response = await list()
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(await response.text()).toBe(body)
  })

  test('a stream that ends normally in the middle of an event is refused: fetch throws, nothing is handed on', async () => {
    const body = `event: message\ndata: ${answer}\n\nevent: message\ndata: ${answer}\n`
    const { list } = listGuard(await answering(http('200 OK', 'text/event-stream', body)))
    const error = await list().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AnswerRefusedError)
    expect((error as AnswerRefusedError).problem).toBe('stream_broken')
  })

  test('a stream that breaks off after a whole answer is refused', async () => {
    // Chunked, and the connection closes before the last chunk.
    const port = await answering(
      `HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n${(answer.length + 23).toString(16)}\r\nevent: message\ndata: ${answer}\n\n\r\n`,
    )
    const error = await listGuard(port).list().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AnswerRefusedError)
    expect((error as AnswerRefusedError).problem).toBe('stream_broken')
  })

  test('a body that is not UTF-8, or a 2xx of another content type, is refused', async () => {
    // The bad byte is inside a string, so only the strict decoding can refuse
    // it: decoded leniently, the text would still be valid JSON.
    const [head, tail] = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [], note: 'X' } }).split('X') as [string, string]
    const latin1 = Buffer.concat([Buffer.from(head), Buffer.from([0xff]), Buffer.from(tail)])
    expect(await listGuard(await answering(http('200 OK', 'application/json', latin1))).list().catch((caught: unknown) => caught)).toBeInstanceOf(
      AnswerRefusedError,
    )
    expect(await listGuard(await answering(http('200 OK', 'text/plain', answer))).list().catch((caught: unknown) => caught)).toBeInstanceOf(
      AnswerRefusedError,
    )
  })

  test('a 400 carries an answer too: refused unless it is one verified response', async () => {
    const error = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'x' } })
    const verified = await listGuard(await answering(http('400 Bad Request', 'text/html', error))).list()
    expect(verified.status).toBe(400)
    expect(await verified.text()).toBe(error)
    const doubled = '{"jsonrpc":"2.0","id":2,"id":1,"error":{"code":-32602,"message":"x"}}'
    const refusedAnswer = await listGuard(await answering(http('400 Bad Request', 'application/json', doubled))).list().catch((caught: unknown) => caught)
    expect((refusedAnswer as AnswerRefusedError).problem).toBe('bad_response')
  })

  test('a 2xx other than 200 is not an answer: a part of one (206) or none (202, 204) is refused', async () => {
    const refusal = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'x' } })
    for (const status of ['206 Partial Content', '202 Accepted', '201 Created']) {
      const error = await listGuard(await answering(http(status, 'application/json', refusal))).list().catch((caught: unknown) => caught)
      expect(error, status).toBeInstanceOf(AnswerRefusedError)
      expect((error as AnswerRefusedError).problem, status).toBe('no_answer')
    }
    const stream = await listGuard(await answering(http('206 Partial Content', 'text/event-stream', `event: message\ndata: ${refusal}\n\n`)))
      .list()
      .catch((caught: unknown) => caught)
    expect(stream).toBeInstanceOf(AnswerRefusedError)
  })

  test('a page of the tool list that names a cursor again is refused: a list that goes round in a circle is never the whole list', async () => {
    const page = (cursor: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [], nextCursor: cursor } })
    const { list } = listGuard(await answering(http('200 OK', 'application/json', page('page-2'))))
    expect((await list()).status).toBe(200)
    const again = await list().catch((caught: unknown) => caught)
    expect(again).toBeInstanceOf(AnswerRefusedError)
    expect((again as AnswerRefusedError).problem).toBe('bad_response')
    // A cursor that is not a non-empty text is refused at once.
    for (const cursor of [5, '', null]) {
      const error = await listGuard(await answering(http('200 OK', 'application/json', page(cursor)))).list().catch((caught: unknown) => caught)
      expect(error, String(cursor)).toBeInstanceOf(AnswerRefusedError)
    }
  })

  test('a status that carries no answer is handed on as it came', async () => {
    const response = await listGuard(await answering(http('500 Internal Server Error', 'text/html', '<html>oops</html>'))).list()
    expect(response.status).toBe(500)
    expect(await response.text()).toBe('<html>oops</html>')
  })

  test('the budget covers all answers of one guard: bytes add up, and the deadline runs from the start', async () => {
    const port = await answering(http('200 OK', 'application/json', answer))
    const bytes = listGuard(port, { maxBytes: answer.length * 2 + 10, deadlineMs: 5_000 })
    await bytes.list()
    await bytes.list()
    expect(chainHas(await bytes.list().catch((caught: unknown) => caught), ResponseTooLargeError)).toBe(true)

    const time = listGuard(port, { maxBytes: 1024 * 1024, deadlineMs: 200 })
    await time.list()
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(await time.list().catch((caught: unknown) => caught)).toBeInstanceOf(DeadlineError)
  })
})

function chainHas(error: unknown, type: new (...args: never[]) => Error): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof type) return true
    current = (current as Error).cause
  }
  return false
}

describe('TLS', () => {
  test('the server name comes from the URL, not from a Host header the caller supplies', async () => {
    const tls = await startSelfSignedTlsServer()
    try {
      const guard = createGuardedFetch({ connectionUrl: `${tls.baseUrl}/mcp/v1`, endpoints: googleEndpoints(tls.baseUrl) })
      const error = await guard
        .fetch(`${tls.baseUrl}/.well-known/openid-configuration`, { headers: { host: 'accounts.google.com' } })
        .catch((caught: unknown) => caught)
      // The certificate is not trusted: nothing was sent.
      expect(error).toBeInstanceOf(NotSentError)
      expect((error as NotSentError).reason).toBe('connect_failed')
      expect(tls.connections).toBe(1)
      // An IP address in the URL: Node sends no server name at all.
      expect(tls.serverNames).toEqual([])
    } finally {
      await tls.stop()
    }
  })
})
