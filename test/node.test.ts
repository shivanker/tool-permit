// The Node entry over a real socket: the client's address that the app sees,
// with and without TRUST_PROXY, and raw request paths that a URL parser in a
// test would otherwise clean up before they reach the server.

import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { connect } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/create-app.ts'
import { createLogger } from '../src/core/log.ts'
import { listen } from '../src/node.ts'
import { testConfig } from './helpers/config.ts'
import { type TestDatabase, createTestDatabase } from './helpers/db.ts'

// An app that shows the forwarding headers it got, and the body of a POST.
const echo = new Hono().all('*', async (c) =>
  c.json({
    xff: c.req.header('x-forwarded-for') ?? null,
    forwarded: c.req.header('forwarded') ?? null,
    realIp: c.req.header('x-real-ip') ?? null,
    other: c.req.header('x-other') ?? null,
    body: c.req.method === 'POST' ? await c.req.text() : null,
  }),
)

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

async function start(fetch: Parameters<typeof listen>[0]['fetch'], trustProxy: boolean): Promise<string> {
  const server = await listen({ fetch, port: 0, hostname: '127.0.0.1', trustProxy })
  servers.push(server)
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const spoofed = {
  'x-forwarded-for': '203.0.113.7',
  forwarded: 'for=203.0.113.7',
  'x-real-ip': '203.0.113.7',
  'x-other': 'kept',
}

describe('the client\'s address in the Node entry', () => {
  it('without TRUST_PROXY, the client\'s headers are replaced by the socket\'s address', async () => {
    const base = await start(echo.fetch, false)
    const res = await fetch(`${base}/x`, { headers: spoofed })
    expect(await res.json()).toEqual({ xff: '127.0.0.1', forwarded: null, realIp: null, other: 'kept', body: null })

    const post = await fetch(`${base}/x`, { method: 'POST', headers: spoofed, body: 'hello body' })
    expect(await post.json()).toMatchObject({ xff: '127.0.0.1', body: 'hello body' })

    const plain = await fetch(`${base}/x`)
    expect(((await plain.json()) as { xff: string }).xff).toBe('127.0.0.1')
  })

  it('with TRUST_PROXY, the headers the proxy set pass unchanged', async () => {
    const base = await start(echo.fetch, true)
    const res = await fetch(`${base}/x`, { headers: spoofed })
    expect(await res.json()).toEqual({
      xff: '203.0.113.7',
      forwarded: 'for=203.0.113.7',
      realIp: '203.0.113.7',
      other: 'kept',
      body: null,
    })
  })
})

describe('raw paths over a socket', () => {
  let db: TestDatabase
  let root: string

  beforeAll(async () => {
    db = await createTestDatabase()
    root = mkdtempSync(join(tmpdir(), 'tp-node-'))
    mkdirSync(join(root, 'public', 'assets'), { recursive: true })
    writeFileSync(join(root, 'public', 'index.html'), '<!doctype html>INDEX')
    writeFileSync(join(root, 'public', 'assets', 'a.js'), 'A')
    writeFileSync(join(root, 'secret.txt'), 'OUTSIDE')
  })
  afterAll(async () => {
    await db.drop()
    rmSync(root, { recursive: true, force: true })
  })

  /** Sends one request line exactly as written and returns the status and body. */
  function raw(base: string, path: string, host = 'localhost:7400'): Promise<{ status: number; body: string }> {
    const { port } = new URL(base)
    return new Promise((resolve, reject) => {
      const socket = connect(Number(port), '127.0.0.1')
      let data = ''
      socket.on('data', (chunk) => (data += chunk.toString('latin1')))
      socket.on('error', reject)
      socket.on('end', () => {
        const status = Number(data.split(' ')[1])
        resolve({ status, body: data.slice(data.indexOf('\r\n\r\n') + 4) })
      })
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)
    })
  }

  it('never leave the table', async () => {
    const app = createApp({ config: testConfig(db.url), pool: db.pool, log: createLogger(() => {}), publicDir: join(root, 'public') })
    const base = await start(app.fetch, false)
    expect(await raw(base, '/assets/a.js')).toMatchObject({ status: 200, body: 'A' })
    for (const path of [
      '/../secret.txt',
      '/assets/../../secret.txt',
      '/..%2fsecret.txt',
      '/%2e%2e/secret.txt',
      '//secret.txt',
      '/assets/..%5c..%5csecret.txt',
      '/assets/a.js/',
      '/assets/a.js.',
      '/assets/a.js%00',
      '/.%2e/.%2e/secret.txt',
    ]) {
      const { status, body } = await raw(base, path)
      expect(body, path).not.toContain('OUTSIDE')
      if (status === 200) expect(body, path).toContain('INDEX')
      else expect([400, 404], path).toContain(status)
    }
    // The agents' host name serves none of it, raw or not.
    expect((await raw(base, '/assets/a.js', 'localhost:7401')).status).toBe(404)
    expect((await raw(base, '/', 'localhost:7401')).status).toBe(404)
  })
})
