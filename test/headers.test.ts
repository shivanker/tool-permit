// The security headers, on every kind of answer of both host names, and that
// the built web app (if it was built) runs under the content security policy.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/create-app.ts'
import { createLogger } from '../src/core/log.ts'
import type { Auth } from '../src/decide/auth.ts'
import { AGENT_CSP, APP_CSP, HSTS, PERMISSIONS_POLICY } from '../src/headers.ts'
import { DEFAULT_PUBLIC_DIR } from '../src/static.ts'
import { testConfig } from './helpers/config.ts'
import { type TestDatabase, createTestDatabase } from './helpers/db.ts'

let db: TestDatabase
let root: string

beforeAll(async () => {
  db = await createTestDatabase()
  root = mkdtempSync(join(tmpdir(), 'tp-headers-'))
  mkdirSync(join(root, 'assets'))
  writeFileSync(join(root, 'index.html'), '<!doctype html>')
  writeFileSync(join(root, 'assets', 'index-abc.js'), '1')
})
afterAll(async () => {
  await db.drop()
  rmSync(root, { recursive: true, force: true })
})

// A login whose routes include one that throws, to see an error answer.
const fakeAuth: Auth = {
  routes: new Hono().get('/boom', () => {
    throw new Error('boom')
  }),
  getSession: async () => null,
  passkeyCount: async () => 0,
}

function makeApp(origins: { app: string; mcp: string }) {
  const config = testConfig(db.url, { APP_ORIGIN: origins.app, MCP_ORIGIN: origins.mcp })
  return createApp({ config, pool: db.pool, log: createLogger(() => {}), auth: fakeAuth, publicDir: root })
}

const local = { app: 'http://localhost:7400', mcp: 'http://localhost:7401' }
const secure = { app: 'https://permit.example', mcp: 'https://mcp.permit.example' }

function get(app: ReturnType<typeof makeApp>, origin: string, path: string, init: RequestInit = {}) {
  const host = new URL(origin).host
  return app.fetch(new Request(`${origin}${path}`, { ...init, headers: { host } }))
}

function expectAppHeaders(res: Response, label: string) {
  expect(res.headers.get('content-security-policy'), label).toBe(APP_CSP)
  expect(res.headers.get('x-content-type-options'), label).toBe('nosniff')
  expect(res.headers.get('referrer-policy'), label).toBe('no-referrer')
  expect(res.headers.get('cross-origin-opener-policy'), label).toBe('same-origin')
  expect(res.headers.get('cross-origin-resource-policy'), label).toBe('same-origin')
  expect(res.headers.get('permissions-policy'), label).toBe(PERMISSIONS_POLICY)
}

describe('security headers on the app host name', () => {
  it('on a static file, an API answer, a 404 and an error answer', async () => {
    const app = makeApp(local)
    const answers: [string, Response][] = [
      ['page', await get(app, local.app, '/calls/x')],
      ['file', await get(app, local.app, '/assets/index-abc.js')],
      ['api', await get(app, local.app, '/api/health')],
      ['404', await get(app, local.app, '/api/nope')],
      ['404 file', await get(app, local.app, '/missing.js')],
      ['error', await get(app, local.app, '/api/auth/boom')],
      ['mcp on the app host', await get(app, local.app, '/mcp/alice')],
    ]
    // /api/nope is 401: signed out, the owner's API says nothing about which routes exist.
    expect(answers.map(([, res]) => res.status)).toEqual([200, 200, 200, 401, 404, 500, 404])
    for (const [label, res] of answers) expectAppHeaders(res, label)
  })

  it('API answers, 404s and errors are never stored; static files keep their own caching', async () => {
    const app = makeApp(local)
    expect((await get(app, local.app, '/api/health')).headers.get('cache-control')).toBe('no-store')
    expect((await get(app, local.app, '/api/nope')).headers.get('cache-control')).toBe('no-store')
    expect((await get(app, local.app, '/api/auth/boom')).headers.get('cache-control')).toBe('no-store')
    expect((await get(app, local.app, '/missing.js')).headers.get('cache-control')).toBe('no-store')
    expect((await get(app, local.app, '/')).headers.get('cache-control')).toBe('no-cache')
    expect((await get(app, local.app, '/assets/index-abc.js')).headers.get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    )
  })

  it('HSTS only when the app origin is https', async () => {
    const plain = makeApp(local)
    expect((await get(plain, local.app, '/')).headers.get('strict-transport-security')).toBeNull()
    expect((await get(plain, local.app, '/api/health')).headers.get('strict-transport-security')).toBeNull()

    const tls = makeApp(secure)
    for (const path of ['/', '/assets/index-abc.js', '/api/health', '/api/nope', '/api/auth/boom']) {
      const res = await get(tls, secure.app, path)
      expectAppHeaders(res, path)
      expect(res.headers.get('strict-transport-security'), path).toBe(HSTS)
    }
  })

  it('the policy is the one the web app documents', () => {
    const readme = readFileSync(join(import.meta.dirname, '..', 'web', 'README.md'), 'utf8')
    const block = readme.split('```').find((part) => part.includes("default-src 'none'"))
    expect(block?.replace(/\s+/g, ' ').trim()).toBe(APP_CSP)
    expect(PERMISSIONS_POLICY).toContain('publickey-credentials-get=(self)')
    expect(PERMISSIONS_POLICY).toContain('publickey-credentials-create=(self)')
  })
})

describe('security headers on the agents\' host name', () => {
  for (const [name, origins] of [['http', local], ['https', secure]] as const) {
    it(`nosniff, no-store and an empty policy, on every answer (${name})`, async () => {
      const app = makeApp(origins)
      const answers = [
        await get(app, origins.mcp, '/mcp/alice', { method: 'POST' }),
        await get(app, origins.mcp, '/'),
        await get(app, origins.mcp, '/api/health'),
        await get(app, origins.mcp, '/assets/index-abc.js'),
      ]
      for (const res of answers) {
        expect(res.headers.get('content-security-policy')).toBe(AGENT_CSP)
        expect(res.headers.get('x-content-type-options')).toBe('nosniff')
        expect(res.headers.get('cache-control')).toBe('no-store')
        expect(res.headers.get('permissions-policy')).toBeNull()
        expect(res.headers.get('strict-transport-security')).toBeNull()
      }
    })
  }

  it('another host name gets the empty policy too', async () => {
    const app = makeApp(local)
    const res = await get(app, 'http://evil.example', '/')
    expect(res.status).toBe(404)
    expect(res.headers.get('content-security-policy')).toBe(AGENT_CSP)
  })
})

describe('the built web app', () => {
  const index = join(DEFAULT_PUBLIC_DIR, 'index.html')
  it.skipIf(!existsSync(index))('has no inline script, inline style or file from another origin', () => {
    const html = readFileSync(index, 'utf8')
    // Every <script> has a src of this origin and no body.
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      expect(match[1]).toMatch(/\bsrc="\/[^/]/)
      expect(match[2]!.trim()).toBe('')
    }
    expect(html).not.toMatch(/<style\b/i)
    expect(html).not.toMatch(/\sstyle=/i)
    expect(html).not.toMatch(/\son[a-z]+=/i)
    // Every src and href is a path of this origin.
    for (const match of html.matchAll(/\s(?:src|href)="([^"]*)"/gi)) {
      expect(match[1]).toMatch(/^\/[^/]/)
    }
  })
})
