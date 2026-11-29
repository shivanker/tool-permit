// The web app served from public/: the in-memory table, the app's own pages,
// caching, and that no path leaves the table or reaches the agents' host name.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../src/create-app.ts'
import { createLogger } from '../src/core/log.ts'
import { testConfig } from './helpers/config.ts'
import { type TestDatabase, createTestDatabase } from './helpers/db.ts'

const APP = 'localhost:7400'
const MCP = 'localhost:7401'
const INDEX = '<!doctype html><title>tool-permit</title><script type="module" src="/assets/index-abc.js"></script>'

let db: TestDatabase
let root: string
let publicDir: string

beforeAll(async () => {
  db = await createTestDatabase()
  root = mkdtempSync(join(tmpdir(), 'tp-static-'))
  publicDir = join(root, 'public')
  mkdirSync(join(publicDir, 'assets'), { recursive: true })
  writeFileSync(join(publicDir, 'index.html'), INDEX)
  writeFileSync(join(publicDir, 'assets', 'index-abc.js'), 'console.log(1)')
  writeFileSync(join(publicDir, 'assets', 'index-abc.css'), 'body{}')
  writeFileSync(join(publicDir, 'favicon.svg'), '<svg/>')
  writeFileSync(join(publicDir, 'sw.js'), 'self.x=1')
  writeFileSync(join(publicDir, 'manifest.webmanifest'), '{}')
  writeFileSync(join(publicDir, 'icon-192.png'), 'png')
  // Never served: a dot file, a type that is not in the table, a link out.
  writeFileSync(join(publicDir, '.env'), 'SECRET=1')
  writeFileSync(join(publicDir, 'notes.md'), '# notes')
  writeFileSync(join(root, 'outside.txt'), 'outside')
  symlinkSync(join(root, 'outside.txt'), join(publicDir, 'link.txt'))
})
afterAll(async () => {
  await db.drop()
  rmSync(root, { recursive: true, force: true })
})

function makeApp(dir = publicDir, lines: string[] = []) {
  return createApp({ config: testConfig(db.url), pool: db.pool, log: createLogger((line) => lines.push(line)), publicDir: dir })
}

function request(app: ReturnType<typeof makeApp>, host: string, path: string, init: RequestInit = {}) {
  // The URL parser cleans up a literal "/../", as Node's server does too;
  // encoded forms reach the app as they are. test/node.test.ts sends raw paths
  // over a socket.
  return app.fetch(new Request(`http://${host}${path}`, { ...init, headers: { host, ...(init.headers as Record<string, string>) } }))
}

describe('static files', () => {
  it('the app\'s pages answer index.html on the app host name', async () => {
    const app = makeApp()
    for (const path of ['/', '/login', '/setup', '/calls/0b8a3c9e-1f2d-4e5f-8a9b-0c1d2e3f4a5b', '/history', '/agents', '/connections', '/oauth/callback', '/settings']) {
      const res = await request(app, APP, path)
      expect(res.status, path).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(res.headers.get('cache-control')).toBe('no-cache')
      expect(await res.text()).toBe(INDEX)
    }
  })

  it('a file answers with its type and cache header', async () => {
    const app = makeApp()
    const cases: [string, string, string][] = [
      ['/assets/index-abc.js', 'text/javascript; charset=utf-8', 'public, max-age=31536000, immutable'],
      ['/assets/index-abc.css', 'text/css; charset=utf-8', 'public, max-age=31536000, immutable'],
      ['/favicon.svg', 'image/svg+xml', 'no-cache'],
      ['/sw.js', 'text/javascript; charset=utf-8', 'no-cache'],
      ['/manifest.webmanifest', 'application/manifest+json', 'no-cache'],
      ['/icon-192.png', 'image/png', 'no-cache'],
      ['/index.html', 'text/html; charset=utf-8', 'no-cache'],
    ]
    for (const [path, type, cache] of cases) {
      const res = await request(app, APP, path)
      expect(res.status, path).toBe(200)
      expect(res.headers.get('content-type'), path).toBe(type)
      expect(res.headers.get('cache-control'), path).toBe(cache)
    }
    expect(await (await request(app, APP, '/assets/index-abc.js')).text()).toBe('console.log(1)')
  })

  it('answers 304 when the browser has the file already', async () => {
    const app = makeApp()
    const first = await request(app, APP, '/sw.js')
    const etag = first.headers.get('etag')
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/)
    const second = await request(app, APP, '/sw.js', { headers: { 'if-none-match': etag! } })
    expect(second.status).toBe(304)
    expect(await second.text()).toBe('')
  })

  it('HEAD answers the headers without the body', async () => {
    const app = makeApp()
    const res = await request(app, APP, '/assets/index-abc.js', { method: 'HEAD' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(res.headers.get('content-length')).toBe(String('console.log(1)'.length))
    expect(await res.text()).toBe('')
    expect((await request(app, APP, '/calls/x', { method: 'HEAD' })).status).toBe(200)
  })

  it('a path under /api/ is never index.html', async () => {
    const app = makeApp()
    for (const path of ['/api/nope', '/api', '/api/', '/api/calls/x']) {
      const res = await request(app, APP, path)
      // Signed out, the owner's API answers 401 for every path, also one that
      // does not exist. What matters here: it is the API's answer, not the app.
      expect([401, 404], path).toContain(res.status)
      expect(res.headers.get('content-type'), path).toMatch(/^application\/json/)
    }
    expect((await request(app, APP, '/api/health')).status).toBe(200)
  })

  it('a missing file with an extension is a 404, not index.html', async () => {
    const app = makeApp()
    for (const path of ['/assets/missing.js', '/robots.txt', '/notes.md', '/.env', '/link.txt', '/calls.']) {
      const res = await request(app, APP, path)
      expect(res.status, path).toBe(404)
      expect(await res.text(), path).not.toContain('<!doctype html>')
    }
  })

  it('no path trick leaves the table', async () => {
    const app = makeApp()
    const tricks = [
      '/..%2foutside.txt',
      '/..%2f..%2fetc%2fpasswd',
      '/../outside.txt',
      '/assets/..%2f..%2foutside.txt',
      '//outside.txt',
      '//assets/index-abc.js',
      '/assets//index-abc.js',
      '/assets%2findex-abc.js',
      '/assets%5cindex-abc.js',
      '/sw.js.',
      '/sw.js%00',
      '/%00',
      '/calls/%00',
      '/%2e%2e/outside.txt',
      '/.%2e/outside.txt',
      '/assets/',
      '/assets',
      '/link.txt',
    ]
    for (const path of tricks) {
      const res = await request(app, APP, path)
      const body = await res.text()
      expect(body, path).not.toContain('outside')
      expect(body, path).not.toContain('root:')
      expect(body, path).not.toContain('SECRET')
      // Either a 404, or index.html for something shaped like a page; never a
      // listing and never a file other than the one asked for.
      if (res.status === 200) expect(body, path).toBe(INDEX)
      else expect(res.status, path).toBe(404)
    }
  })

  it('the agents\' host name serves none of it', async () => {
    const app = makeApp()
    for (const path of ['/', '/index.html', '/assets/index-abc.js', '/favicon.svg', '/sw.js', '/calls/x', '/login']) {
      const res = await request(app, MCP, path)
      expect(res.status, path).toBe(404)
      expect(await res.text(), path).not.toContain('<!doctype html>')
    }
  })

  it('another host name serves none of it', async () => {
    const app = makeApp()
    expect((await request(app, 'evil.example', '/')).status).toBe(404)
    expect((await request(app, 'evil.example', '/assets/index-abc.js')).status).toBe(404)
  })

  it('only GET and HEAD are served', async () => {
    const app = makeApp()
    expect((await request(app, APP, '/', { method: 'POST' })).status).toBe(404)
    expect((await request(app, APP, '/assets/index-abc.js', { method: 'DELETE' })).status).toBe(404)
  })

  it('without public/ the server starts, answers 404 for the app, and logs once', async () => {
    const lines: string[] = []
    const app = makeApp(join(root, 'does-not-exist'), lines)
    expect((await request(app, APP, '/')).status).toBe(404)
    expect((await request(app, APP, '/calls/x')).status).toBe(404)
    expect((await request(app, APP, '/api/health')).status).toBe(200)
    expect(lines.filter((line) => line.includes('static_files_missing'))).toHaveLength(1)
  })

  it('reads the files once, at start-up', async () => {
    const dir = join(root, 'once')
    mkdirSync(dir)
    writeFileSync(join(dir, 'index.html'), 'v1')
    const app = makeApp(dir)
    writeFileSync(join(dir, 'index.html'), 'v2')
    writeFileSync(join(dir, 'new.js'), 'late')
    expect(await (await request(app, APP, '/')).text()).toBe('v1')
    expect((await request(app, APP, '/new.js')).status).toBe(404)
  })
})
