// Serves the built web app (public/) from the server itself, the same way on
// Vercel and in Docker, so that one set of security headers covers every
// answer (see src/headers.ts and docs/design.md, "Hosting").
//
// The files are read once, at start-up, into a table in memory: the app is a
// few hundred KB. A request is looked up in that table by its exact path and
// never touches the file system, so no path, however encoded, can reach a
// file outside public/, and there is no directory listing.
//
// create-app.ts mounts this only for the app host name. The agents' host name
// never serves the app.

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { MiddlewareHandler } from 'hono'
import type { Logger } from './core/log.ts'

/** public/ next to src/. On Vercel, vercel.json includes it in the function. */
export const DEFAULT_PUBLIC_DIR = join(import.meta.dirname, '..', 'public')

// A fixed table of content types. A file with any other extension is not served.
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

// Vite names the files under /assets/ by a hash of their content, so a new
// build gives new names and these can be kept for a year. Everything else
// (index.html, sw.js, the manifest, the icons) keeps its name across builds:
// the browser must ask each time, and gets a 304 when nothing changed.
const IMMUTABLE = 'public, max-age=31536000, immutable'
const REVALIDATE = 'no-cache'

export interface StaticFile {
  body: Uint8Array<ArrayBuffer>
  contentType: string
  cacheControl: string
  etag: string
}

/** The files by URL path, for example "/assets/index-abc.js". */
export type StaticTable = ReadonlyMap<string, StaticFile>

function extension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot).toLowerCase()
}

/**
 * Reads every regular file under `dir` whose type is in the table. Dot files,
 * symbolic links and unknown types are left out. If `dir` does not exist, the
 * table is empty and one line is logged: the server still starts, and the
 * app's paths answer 404 (the API tests need no web build).
 */
export function loadStaticFiles(dir: string, log: Logger): StaticTable {
  const table = new Map<string, StaticFile>()
  let entries
  try {
    entries = readdirSync(dir, { recursive: true, withFileTypes: true })
  } catch {
    log.warn('static_files_missing', { dir })
    return table
  }
  let skipped = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const full = join(entry.parentPath, entry.name)
    const parts = relative(dir, full).split(sep)
    const type = CONTENT_TYPES[extension(entry.name)]
    if (type === undefined || parts.some((part) => part.startsWith('.'))) {
      skipped += 1
      continue
    }
    const body = new Uint8Array(readFileSync(full))
    const path = '/' + parts.join('/')
    table.set(path, {
      body,
      contentType: type,
      cacheControl: path.startsWith('/assets/') ? IMMUTABLE : REVALIDATE,
      etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`,
    })
  }
  log.info('static_files_loaded', { files: table.size, skipped })
  return table
}

// A path that may be one of the app's own pages (/, /calls/<id>, /setup...):
// segments of plain characters, none empty, none starting with a dot, and the
// last without a dot. Anything else that is not a file is a 404, so a mistyped
// /assets/x.js is not answered with HTML, and odd paths get no page at all.
const SEGMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/
function isAppRoute(path: string): boolean {
  if (path === '/') return true
  const segments = path.slice(1).split('/')
  const last = segments[segments.length - 1] ?? ''
  return segments.every((segment) => SEGMENT.test(segment)) && !last.includes('.')
}

function isServerPath(path: string): boolean {
  return ['/api', '/mcp'].some((prefix) => path === prefix || path.startsWith(prefix + '/'))
}

/**
 * Middleware for GET and HEAD on the app host name: a file in the table
 * answers that file; another path that may be one of the app's pages answers
 * index.html, which then shows the page. Everything else, and every path
 * under /api/ and /mcp/, goes on to the rest of the app.
 */
export function serveStatic(table: StaticTable): MiddlewareHandler {
  const index = table.get('/index.html')
  return async (c, next) => {
    const method = c.req.method
    if (method !== 'GET' && method !== 'HEAD') return next()
    const path = c.req.path
    if (isServerPath(path)) return next()
    const file = table.get(path) ?? (index !== undefined && isAppRoute(path) ? index : undefined)
    if (file === undefined) return next()

    const headers = {
      'Content-Type': file.contentType,
      'Cache-Control': file.cacheControl,
      ETag: file.etag,
    }
    const ifNoneMatch = c.req.header('if-none-match')
    if (ifNoneMatch !== undefined && ifNoneMatch.split(',').some((tag) => tag.trim() === file.etag)) {
      return c.body(null, 304, headers)
    }
    // Hono answers a HEAD with the GET answer's headers and no body.
    return c.body(file.body, 200, { ...headers, 'Content-Length': String(file.body.byteLength) })
  }
}
