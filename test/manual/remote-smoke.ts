// A smoke test of a deployed tool-permit that has no Google connection yet:
//
//   SMOKE_SETUP_LINK=<link from `cli.ts setup-link`> node test/manual/remote-smoke.ts <app origin> <agents' origin> <profile>
//
// With a software passkey it enrols the profile through the setup link,
// reads /api/me, makes an agent, lists the agent's tools and asks check_call
// for an id that does not exist, disables the agent, and signs out. It prints
// how long each step took. Use it on a test profile only: the passkey lives
// in this process and is gone when it ends.

import type { Hono } from 'hono'
import type { CreatedAgent, Me } from '../../src/decide/api-types.ts'
import { Authenticator, Browser, registerPasskey, signInWithPasskey } from '../helpers/login.ts'

const [appOrigin, mcpOrigin, profile] = process.argv.slice(2)
const link = process.env.SMOKE_SETUP_LINK ?? ''
if (appOrigin === undefined || mcpOrigin === undefined || profile === undefined || !link.includes('#')) {
  console.error('usage: SMOKE_SETUP_LINK=<link> node test/manual/remote-smoke.ts <app origin> <agents origin> <profile>')
  process.exit(2)
}

async function timed<T>(label: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now()
  const value = await work()
  console.log(`  ${label}: ${Math.round(performance.now() - start)} ms`)
  return value
}
function must(condition: boolean, text: string): asserts condition {
  if (!condition) throw new Error(text)
}

async function main(): Promise<void> {
  const network = { request: (url: string, init?: RequestInit) => fetch(url, init) } as unknown as Hono
  const owner = new Browser(network, appOrigin as string)
  const authenticator = new Authenticator()

  const health = await timed('GET /api/health (first request)', () => fetch(`${appOrigin}/api/health`))
  must(health.status === 200, `health answered ${health.status}`)

  const enrolled = await timed('enrol a passkey with the setup link (3 requests)', () =>
    registerPasskey(owner, authenticator, { token: link.slice(link.indexOf('#') + 1) }),
  )
  must(enrolled.status === 200, `enrolment answered ${enrolled.status}`)
  const cookies = [...owner.cookies.keys()]
  must(cookies.some((name) => name.startsWith('__Secure-')) || appOrigin!.startsWith('http://'), 'the session cookie has no __Secure- prefix')

  const me = await timed('GET /api/me', async () => owner.request('GET', '/api/me'))
  must(me.status === 200, `/api/me answered ${me.status}`)
  const info = (await me.json()) as Me
  must(info.profile === profile && info.passkeys === 1, 'the profile or its passkey count is not as expected')

  // The same passkey signs in again, in a fresh browser.
  const again = new Browser(network, appOrigin as string)
  const signedIn = await timed('sign in with the passkey (2 requests)', () => signInWithPasskey(again, authenticator))
  must(signedIn.status === 200, `sign-in answered ${signedIn.status}`)

  const created = await timed('POST /api/agents', async () => owner.request('POST', '/api/agents', { body: { name: `smoke-${Date.now() % 100000}` } }))
  must(created.status === 200, `creating an agent answered ${created.status}`)
  const agent = (await created.json()) as CreatedAgent

  const asAgent = async (body: unknown, key: string | null) => {
    const response = await fetch(`${mcpOrigin}/mcp/${profile}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(key === null ? {} : { authorization: `Bearer ${key}` }) },
      body: JSON.stringify(body),
    })
    return { status: response.status, text: await response.text() }
  }
  must((await asAgent({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, null)).status === 401, 'no key is not 401')
  const tools = await timed('agent: tools/list', () => asAgent({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, agent.key))
  must(tools.status === 200 && tools.text.includes('check_call'), `tools/list answered ${tools.status}`)
  const check = await timed('agent: check_call for an id that does not exist', () =>
    asAgent({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'check_call', arguments: { id: '00000000-0000-4000-8000-000000000000' } } }, agent.key),
  )
  must(check.status === 200 && check.text.includes('no such call'), 'check_call did not say "no such call"')
  for (let i = 0; i < 5; i++) await timed(`agent: tools/list again (${i + 1})`, () => asAgent({ jsonrpc: '2.0', id: 10 + i, method: 'tools/list' }, agent.key))

  const disabled = await owner.request('POST', `/api/agents/${agent.agent.id}/disable`, { body: {} })
  must(disabled.status === 200, `disabling the agent answered ${disabled.status}`)
  must((await asAgent({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, agent.key)).status === 401, 'a disabled agent is not 401')

  const out = await owner.request('POST', '/api/auth/sign-out', { body: {} })
  must(out.status === 200, `sign-out answered ${out.status}`)
  must((await owner.request('GET', '/api/me')).status === 401, 'the session survived the sign-out')
  console.log('  all steps passed')
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(`remote smoke: ${error instanceof Error ? error.message : 'failed'}`)
    process.exit(1)
  },
)
