// Helpers for the MCP endpoint's tests: agents with real keys, a fake runner
// that drives the real call store, raw JSON-RPC requests, a captured log, and
// a real HTTP server on 127.0.0.1.

import type { AddressInfo } from 'node:net'
import { type ServerType, serve } from '@hono/node-server'
import { Hono } from 'hono'
import { newAgentKey } from '../../src/core/agent-key.ts'
import { type Call, claimCall, finishCall, markDispatched } from '../../src/core/calls.ts'
import { createLogger } from '../../src/core/log.ts'
import type { Deps, Outcome, Runner } from '../../src/core/types.ts'
import type { Pool } from '../../src/db.ts'
import { createSubmitRoutes } from '../../src/submit/routes.ts'
import { testConfig } from '../helpers/config.ts'
import type { TestDatabase } from '../helpers/db.ts'

export interface KeyedAgent {
  id: string
  name: string
  key: string
}

/** An agent with a real key; only the key's hash is stored, as the owner's API does. */
export async function makeKeyedAgent(pool: Pool, profile: string, name: string): Promise<KeyedAgent> {
  const { key, hash } = newAgentKey()
  const result = await pool.query<{ id: string }>('INSERT INTO agents (profile, name, key_hash) VALUES ($1, $2, $3) RETURNING id', [
    profile,
    name,
    hash,
  ])
  return { id: (result.rows[0] as { id: string }).id, name, key }
}

/** Deps whose log lines are kept in `lines`, and the work handed to `deps.background` in `background`. */
export function capturedDeps(
  db: TestDatabase,
  overrides: Record<string, string | undefined> = {},
): { deps: Deps; lines: string[]; background: Promise<unknown>[] } {
  const lines: string[] = []
  const background: Promise<unknown>[] = []
  const deps: Deps = {
    config: testConfig(db.url, overrides).shared,
    pool: db.pool,
    log: createLogger((line) => lines.push(line)),
    background: (work) => {
      background.push(work)
    },
  }
  return { deps, lines, background }
}

/**
 * What the fake runner does with a claimed call: finish it with an outcome;
 * mark it dispatched and then wait, with run() unresolved, until release() is
 * called, and then finish it as succeeded with the text "Finished late."
 * (`hang`); or do nothing at all, not even claim (`noop`).
 */
export type FakeBehaviour = Outcome | 'hang' | 'noop'

export interface FakeRunner extends Runner {
  /** The ids that run() was called with, in order. */
  runs: string[]
  behaviour: FakeBehaviour
  /** Lets every `hang` run go on and finish. */
  release(): void
}

/** A runner that claims, marks dispatched and finishes through the real store, as the executor does. */
export function fakeRunner(deps: Deps, behaviour: FakeBehaviour = succeeded('sent')): FakeRunner {
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const runner: FakeRunner = {
    runs: [],
    behaviour,
    release: () => release(),
    async run(profile, callId) {
      runner.runs.push(callId)
      if (runner.behaviour === 'noop') return
      const claim = await claimCall(deps, profile, callId)
      if (claim.kind !== 'claimed') return
      await markDispatched(deps, profile, callId, claim.run.runToken)
      if (runner.behaviour === 'hang') {
        await released
        await finishCall(deps, profile, callId, claim.run.runToken, succeeded('Finished late.'))
        return
      }
      await finishCall(deps, profile, callId, claim.run.runToken, runner.behaviour)
    },
  }
  return runner
}

export function succeeded(text: string): Outcome {
  return { kind: 'succeeded', result: { content: [{ type: 'text', text }], structuredContent: { id: 'msg-1' } } }
}

/** The submit routes mounted at /mcp, as create-app.ts mounts them. */
export function submitApp(deps: Deps, runner: Runner, notify?: (profile: string, call: Call) => Promise<void>): Hono {
  return new Hono().route('/mcp', createSubmitRoutes(deps, runner, notify))
}

/** A JSON-RPC answer, as the tests read it. */
export interface RpcAnswer {
  status: number
  body: {
    id?: unknown
    result?: { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown; isError?: boolean; _meta?: Record<string, unknown>; tools?: Array<Record<string, unknown>> }
    error?: { code: number; message: string }
  } | null
  text: string
}

let nextId = 1

/** POSTs a raw body (a string is sent as is) to /mcp/<profile>, as a 2025-era client without a session would. */
export async function post(
  app: Hono,
  profile: string,
  key: string | null,
  body: unknown,
  options: { headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<RpcAnswer> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(key === null ? {} : { authorization: `Bearer ${key}` }),
    ...options.headers,
  }
  const response = await app.request(`http://localhost/mcp/${profile}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  })
  const text = await response.text()
  let parsed: RpcAnswer['body'] = null
  try {
    parsed = JSON.parse(text) as RpcAnswer['body']
  } catch {
    parsed = null
  }
  return { status: response.status, body: parsed, text }
}

export function callRequest(name: string, args: unknown, extra: Record<string, unknown> = {}) {
  return { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args, ...extra } }
}

export function listRequest() {
  return { jsonrpc: '2.0', id: nextId++, method: 'tools/list' }
}

/** The text of a tool result's first block. */
export function resultText(answer: RpcAnswer): string {
  return answer.body?.result?.content?.[0]?.text ?? ''
}

/** What an answer says about its call, for a program: `{ id, status }`. Undefined if it belongs to no call. */
export function callMeta(answer: RpcAnswer): unknown {
  return answer.body?.result?._meta?.['tool-permit/call']
}

/** The call id that a receipt names. */
export function receiptId(answer: RpcAnswer): string {
  const match = /Call id: ([0-9a-f-]{36})/.exec(resultText(answer))
  if (match === null) throw new Error(`no call id in: ${answer.text}`)
  return match[1] as string
}

export async function callRows(pool: Pool, agentId: string) {
  const result = await pool.query<{ id: string; status: string; args_sealed: Buffer | null; agent_name: string; waiting_until: Date | null }>(
    'SELECT id, status, args_sealed, agent_name, waiting_until FROM calls WHERE agent_id = $1 ORDER BY created_at',
    [agentId],
  )
  return result.rows
}

export async function countCalls(pool: Pool): Promise<number> {
  const result = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM calls')
  return (result.rows[0] as { n: number }).n
}

/** Waits until `check` returns true, or fails after `ms`. */
export async function waitFor(check: () => Promise<boolean>, ms = 5_000): Promise<void> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('timed out waiting')
}

/** Serves `app` over real HTTP on 127.0.0.1, on a free port. */
export async function startHttp(app: Hono): Promise<{ url: string; close: () => Promise<void> }> {
  let server: ServerType | undefined
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info: AddressInfo) => resolve(info.port))
  })
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        const s = server as ServerType & { closeAllConnections?: () => void }
        s.closeAllConnections?.()
        s.close(() => resolve())
      }),
  }
}
