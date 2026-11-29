// The guarded fetch against real sockets on 127.0.0.1: a request is sent
// once, and "never connected" is recognised by the guard itself, not assumed.

import { createServer, type Server } from 'node:net'
import { afterEach, describe, expect, test } from 'vitest'
import { type Attempt, createGuardedFetch, NotSentError } from '../../src/execute/fetch.ts'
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
    const response = await guard.fetch(`${base}/mcp/v1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const reading = response.text().catch((caught: unknown) => caught)
    guard.close()
    const started = Date.now()
    expect(await reading).toBeInstanceOf(Error)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(await waitUntil(() => state.closed)).toBe(true)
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
