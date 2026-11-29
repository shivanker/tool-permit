// A whole tool-permit on this machine, for trying real agents (Claude Code,
// Codex) against it by hand:
//
//   node test/manual/local-stack.ts
//
// It starts the server on 127.0.0.1:7400 with a fresh database in the tests'
// Postgres (scripts/test-db.sh) and the fake Google, enrols the profile
// `alice` with a software passkey, connects her "Gmail" (the fake), and makes
// two agents. It prints where the agents' keys are (a file, mode 600) and
// then plays the owner: a small control server on 127.0.0.1:7499 says how.
//
//   curl -X POST 127.0.0.1:7499/mode/approve   approve each call, and answer Google's form
//   curl -X POST 127.0.0.1:7499/mode/deny      deny each call, with a reason
//   curl -X POST 127.0.0.1:7499/mode/ignore    decide nothing
//   curl -X POST 127.0.0.1:7499/mode/late      approve a call once no agent waits for it
//   curl 127.0.0.1:7499/state                  the calls, and what reached the fake Google
//   curl -X POST 127.0.0.1:7499/reset          forget what reached the fake Google
//
// Nothing here is real: no mail is sent, and the database is dropped at exit.

import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { serve } from '@hono/node-server'
import { createLogger } from '../../src/core/log.ts'
import { createApp } from '../../src/create-app.ts'
import type { CallDetail, CallList, Connection, ConnectStarted, CreatedAgent } from '../../src/decide/api-types.ts'
import { syncProfiles } from '../../src/migrate.ts'
import { signIn, startFakeGoogle } from '../fake-google/server.ts'
import { testConfig } from '../helpers/config.ts'
import { createTestDatabase } from '../helpers/db.ts'
import { enrol } from '../helpers/login.ts'

type Mode = 'approve' | 'deny' | 'ignore' | 'late'

const PORT = 7400
const CONTROL_PORT = 7499
// Two names for one listener: the browser's and the agents'. The server tells
// them apart by the Host header.
const APP_ORIGIN = `http://localhost:${PORT}`
const MCP_ORIGIN = `http://127.0.0.1:${PORT}`
const keysFile = process.argv[2] ?? `${process.cwd()}/.local-stack/keys.json`
const holdSeconds = process.argv[3] ?? '45'

const json = async <T>(response: Response): Promise<T> => (await response.json()) as T

async function main(): Promise<void> {
  const db = await createTestDatabase()
  const fake = await startFakeGoogle()
  const config = testConfig(db.url, {
    APP_ORIGIN,
    MCP_ORIGIN,
    PROFILES: 'alice:Alice',
    TEST_GOOGLE_BASE_URL: fake.baseUrl,
    GOOGLE_CLIENT_ID: fake.clientId,
    GOOGLE_CLIENT_SECRET: fake.clientSecret,
    HOLD_SECONDS: holdSeconds,
  })
  // As in Google's console: the client's one registered redirect URI.
  fake.redirectUris.push(`${APP_ORIGIN}/oauth/callback`)
  await syncProfiles(db.pool, config.shared.profiles)
  const events: string[] = []
  const log = createLogger((line) => {
    events.push(line)
    if (events.length > 2000) events.shift()
  })
  const app = createApp({ config, pool: db.pool, log })
  const server = serve({ fetch: app.fetch, port: PORT, hostname: '127.0.0.1' })

  // The owner: a software passkey, a connection signed in at the fake Google.
  const owner = (await enrol(app, db.pool, config, 'alice')).browser
  const connection = await json<Connection>(await owner.request('POST', '/api/connections', { body: { kind: 'gmail', name: 'gmail' } }))
  const started = await json<ConnectStarted>(await owner.request('POST', `/api/connections/${connection.id}/connect`, { body: {} }))
  const finished = await owner.request('POST', '/api/oauth/finish', { body: { query: (await signIn(started.authorizationUrl)).toString() } })
  if (finished.status !== 200) throw new Error(`the sign-in at the fake Google answered ${finished.status}`)

  const keys: Record<string, { url: string; key: string }> = {}
  for (const name of ['claude-code', 'codex']) {
    const created = await json<CreatedAgent>(await owner.request('POST', '/api/agents', { body: { name } }))
    await owner.request('PUT', `/api/agents/${created.agent.id}/grants`, { body: { connectionIds: [connection.id] } })
    keys[name] = { url: `${MCP_ORIGIN}/mcp/alice`, key: created.key }
  }
  mkdirSync(dirname(keysFile), { recursive: true })
  writeFileSync(keysFile, JSON.stringify(keys, null, 2), { mode: 0o600 })

  // The owner's decisions, by mode.
  let mode: Mode = 'ignore'
  const decided = new Set<string>()
  const openCalls = async () => (await json<CallList>(await owner.request('GET', '/api/calls', { query: { view: 'open' } }))).calls
  const act = async (): Promise<void> => {
    if (mode === 'ignore') return
    for (const summary of await openCalls()) {
      const card = await json<CallDetail>(await owner.request('GET', `/api/calls/${summary.id}`))
      if (card.status === 'needs_confirmation' && card.confirmation !== null && mode !== 'deny') {
        await owner.request('POST', `/api/calls/${card.id}/confirm`, { body: { confirmationId: card.confirmation.id, choice: 'ALLOW_ONCE' } })
        continue
      }
      if (card.status !== 'pending' || decided.has(card.id)) continue
      if (mode === 'late' && card.agentWaiting) continue
      decided.add(card.id)
      if (mode === 'deny') {
        await owner.request('POST', `/api/calls/${card.id}/deny`, { body: { reason: 'Not now. Ask me again tomorrow.' } })
      } else {
        await owner.request('POST', `/api/calls/${card.id}/approve`, { body: { bindingHash: card.bindingHash } })
      }
    }
  }
  const timer = setInterval(() => void act().catch(() => {}), 500)

  const control = createServer((request, response) => {
    void (async () => {
      const url = request.url ?? '/'
      const send = (body: unknown) => {
        response.setHeader('content-type', 'application/json')
        response.end(`${JSON.stringify(body, null, 2)}\n`)
      }
      const setMode = /^\/mode\/(approve|deny|ignore|late)$/.exec(url)
      if (request.method === 'POST' && setMode) {
        mode = setMode[1] as Mode
        return send({ mode })
      }
      if (request.method === 'POST' && url === '/reset') {
        fake.reset()
        return send({ ok: true })
      }
      if (request.method === 'POST' && /^\/rounds\/[0-3]$/.test(url)) {
        fake.switches.confirmationRounds = Number(url.slice(-1))
        return send({ confirmationRounds: fake.switches.confirmationRounds })
      }
      if (url === '/state') {
        const calls = await db.pool.query(
          `SELECT id, agent_name, tool, status, error, decided_by, rounds, created_at, finished_at FROM calls ORDER BY created_at`,
        )
        return send({
          mode,
          calls: calls.rows,
          toolCallsAtGoogle: fake.toolCalls().length,
          sentMail: fake.sentMail.map((item) => item.arguments),
          requests: events.filter((line) => line.includes('"mcp_request"') || line.includes('"hold_ended"') || line.includes('"call_answered"')).slice(-40),
        })
      }
      response.statusCode = 404
      send({ error: 'not found' })
    })().catch(() => {
      response.statusCode = 500
      response.end()
    })
  })
  control.listen(CONTROL_PORT, '127.0.0.1')

  console.log(`tool-permit is at ${APP_ORIGIN} (the app) and ${MCP_ORIGIN}/mcp/alice (agents).`)
  console.log(`The agents' keys are in ${keysFile}. The owner's decisions: http://127.0.0.1:${CONTROL_PORT}`)

  const stop = () => {
    clearInterval(timer)
    control.close()
    server.close()
    void fake
      .stop()
      .then(() => db.drop())
      .finally(() => process.exit(0))
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'failed')
  process.exit(1)
})
