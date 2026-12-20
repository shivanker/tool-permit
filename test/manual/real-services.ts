// One request to each real service through the executor, with keys that are
// made up, so every service answers with a refusal:
//
//   node test/manual/real-services.ts
//
// It shows that a request leaves over https, once, in a form the service
// reads, and that its answer comes back as text. It proves nothing about a
// working key: a made-up AWS key is refused before the signature is looked
// at. It needs the tests' Postgres (scripts/test-db.sh), and its database is
// dropped at the end.

import { approveCall, createCall, getCall, openCallResult } from '../../src/core/calls.ts'
import type { KeyConnectionKind } from '../../src/core/catalogue.ts'
import { createLogger } from '../../src/core/log.ts'
import type { ApiKeyInput, Deps } from '../../src/core/types.ts'
import { createExecutor } from '../../src/execute/index.ts'
import { grant, makeAgent, makeProfiles } from '../core/fixtures.ts'
import { makeApiConnection } from '../helpers/api-connection.ts'
import { testConfig } from '../helpers/config.ts'
import { createTestDatabase } from '../helpers/db.ts'

const TOKEN = { token: 'tool-permit-smoke-test-not-a-key' }
const AWS = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }

const REQUESTS: [KeyConnectionKind, ApiKeyInput, Record<string, unknown>][] = [
  ['github', TOKEN, { method: 'GET', path: '/rate_limit' }],
  ['github', TOKEN, { method: 'POST', path: '/markdown', json: { text: 'hello', mode: 'markdown' } }],
  ['vercel', TOKEN, { method: 'GET', path: '/v2/user' }],
  ['cloudflare', TOKEN, { method: 'GET', path: '/client/v4/user/tokens/verify' }],
  [
    'aws',
    AWS,
    {
      method: 'POST',
      host: 'sts.us-east-1.amazonaws.com',
      path: '/',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'Action=GetCallerIdentity&Version=2011-06-15',
    },
  ],
]

async function main(): Promise<void> {
  const db = await createTestDatabase()
  try {
    await makeProfiles(db.pool)
    const config = testConfig(db.url)
    // Event names and short fields only, as always; shown so that a failure can be read.
    const deps: Deps = { config: config.shared, pool: db.pool, log: createLogger((line) => console.log(`    ${line}`)) }
    const executor = createExecutor(deps, config.execute)
    const agentId = await makeAgent(db.pool, 'alice', 'smoke')
    let n = 0
    for (const [kind, key, args] of REQUESTS) {
      const connection = await makeApiConnection(db.pool, 'alice', `${kind}-${++n}`, kind)
      await executor.setKey('alice', connection.id, key, 'made-up key')
      await grant(db.pool, 'alice', agentId, connection.id)
      const made = await createCall(deps, { profile: 'alice', agentId, connectionId: connection.id, tool: 'request', arguments: args })
      if (!made.ok) throw new Error(`${kind}: not created: ${made.reason} ${made.detail ?? ''}`)
      const approved = await approveCall(deps, 'alice', made.call.id, made.call.bindingHash.toString('hex'))
      if (!approved.ok) throw new Error(`${kind}: not approved`)
      await executor.run('alice', made.call.id)
      const call = (await getCall(deps, 'alice', made.call.id))!
      const text = (openCallResult(config.shared.historyKey, call)?.content[0] as { text?: string } | undefined)?.text ?? ''
      console.log(`${kind} ${String(args.method)} ${String(args.path)}: ${call.status}${call.error === null ? '' : ` (${call.error})`}, HTTP ${call.httpStatus ?? '-'}`)
      console.log(text.split('\n').slice(0, 12).map((line) => `  | ${line.slice(0, 160)}`).join('\n'))
    }
  } finally {
    await db.drop()
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error)
    process.exit(1)
  },
)
