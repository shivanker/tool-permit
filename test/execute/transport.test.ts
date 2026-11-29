// The guarded fetch against real sockets on 127.0.0.1: a request is sent
// once, and "never connected" is recognised by the guard itself, not assumed.

import { createServer, type Server } from 'node:net'
import { afterEach, describe, expect, test } from 'vitest'
import { type Attempt, createGuardedFetch, NotSentError } from '../../src/execute/fetch.ts'
import { googleEndpoints } from '../../src/execute/google.ts'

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
