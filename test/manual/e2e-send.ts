// One send through a running stack, from outside, as scripts/e2e.sh runs it
// against the Compose test stack (the app, Postgres and the fake Google):
//
//   E2E_SETUP_LINK=<link from `cli.ts setup-link`> node test/manual/e2e-send.ts <app origin> <agents' origin>
//
// It does what a person and an agent would do over HTTP: enrol a passkey with
// the setup link (a software authenticator), connect Gmail (the fake), make an
// agent, let the agent ask to send a mail, approve it, answer Google's form,
// and check that the agent's held request returns the result. Exit code 0
// means all of it worked. Nothing secret is printed.

import type { Hono } from 'hono'
import type { CallDetail, CallList, Connection, ConnectStarted, CreatedAgent } from '../../src/decide/api-types.ts'
import { signIn } from '../fake-google/server.ts'
import { Authenticator, Browser, registerPasskey } from '../helpers/login.ts'

const [appOrigin, mcpOrigin] = process.argv.slice(2)
const link = process.env.E2E_SETUP_LINK ?? ''
if (appOrigin === undefined || mcpOrigin === undefined || !link.includes('#')) {
  console.error('usage: E2E_SETUP_LINK=<link> node test/manual/e2e-send.ts <app origin> <agents origin>')
  process.exit(2)
}

const json = async <T>(response: Response): Promise<T> => (await response.json()) as T
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function step(text: string): void {
  console.log(`  ${text}`)
}
function must(condition: boolean, text: string): asserts condition {
  if (!condition) throw new Error(text)
}

async function main(): Promise<void> {
  // The test helpers' Browser talks to an in-process app; here its requests go
  // over the network instead.
  const network = { request: (url: string, init?: RequestInit) => fetch(url, init) } as unknown as Hono
  const owner = new Browser(network, appOrigin as string)

  const enrolled = await registerPasskey(owner, new Authenticator(), { token: link.slice(link.indexOf('#') + 1) })
  must(enrolled.status === 200, `enrolment answered ${enrolled.status}`)
  must((await owner.request('GET', '/api/me')).status === 200, 'the session does not work')
  step('the owner enrolled a passkey with the setup link and is signed in')

  const connection = await json<Connection>(await owner.request('POST', '/api/connections', { body: { kind: 'gmail', name: 'gmail' } }))
  const started = await json<ConnectStarted>(await owner.request('POST', `/api/connections/${connection.id}/connect`, { body: {} }))
  must(typeof started.authorizationUrl === 'string', 'no authorization URL')
  const finished = await owner.request('POST', '/api/oauth/finish', { body: { query: (await signIn(started.authorizationUrl)).toString() } })
  must(finished.status === 200, `the sign-in answered ${finished.status}`)
  const { connections } = await json<{ connections: Connection[] }>(await owner.request('GET', '/api/connections'))
  must(connections[0]?.status === 'connected', 'the connection is not connected')
  step('Gmail (the fake) is connected')

  const agent = await json<CreatedAgent>(await owner.request('POST', '/api/agents', { body: { name: 'e2e-agent' } }))
  const granted = await owner.request('PUT', `/api/agents/${agent.agent.id}/grants`, { body: { connectionIds: [connection.id] } })
  must(granted.status === 200, `grants answered ${granted.status}`)

  const asAgent = async (body: unknown): Promise<{ status: number; body: { result?: { content?: { text?: string }[]; isError?: boolean; tools?: { name: string }[] } } }> => {
    const response = await fetch(`${mcpOrigin}/mcp/alice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${agent.key}` },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: (await response.json()) as never }
  }
  const tools = await asAgent({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  must(tools.status === 200, `tools/list answered ${tools.status}`)
  must(JSON.stringify(tools.body.result?.tools?.map((tool) => tool.name)) === '["gmail__send_message","check_call"]', 'the tool list is not as expected')
  step('the agent sees gmail__send_message and check_call')

  const args = { to: ['dana@example.com'], subject: 'End to end', body: 'Sent through the whole stack.' }
  const asked = asAgent({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gmail__send_message', arguments: args } })

  // The owner: find the held call, approve it, answer Google's form.
  let card: CallDetail | null = null
  for (let i = 0; i < 100 && card === null; i++) {
    const open = (await json<CallList>(await owner.request('GET', '/api/calls', { query: { view: 'open' } }))).calls
    if (open.length === 1) card = await json<CallDetail>(await owner.request('GET', `/api/calls/${open[0]!.id}`))
    else await sleep(100)
  }
  must(card !== null, 'the held call did not show up')
  // The stored arguments are in canonical order (sorted keys), so compare field by field.
  const shown = card.arguments ?? {}
  must(
    Object.keys(shown).length === 3 && JSON.stringify(shown.to) === JSON.stringify(args.to) && shown.subject === args.subject && shown.body === args.body,
    'the card does not show the arguments as sent',
  )
  const approved = await json<CallDetail>(await owner.request('POST', `/api/calls/${card.id}/approve`, { body: { bindingHash: card.bindingHash } }))
  must(approved.status === 'needs_confirmation' && approved.confirmation !== null, `after the approval the call is ${approved.status}`)
  step('the owner approved, and Google asked for its own confirmation')
  const confirmed = await json<CallDetail>(
    await owner.request('POST', `/api/calls/${card.id}/confirm`, { body: { confirmationId: approved.confirmation.id, choice: 'ALLOW_ONCE' } }),
  )
  must(confirmed.status === 'succeeded', `after the confirmation the call is ${confirmed.status}`)

  const answer = await asked
  must(answer.status === 200 && answer.body.result?.isError !== true, 'the agent did not get a result')
  must((answer.body.result?.content?.[0]?.text ?? '').includes('SENT'), 'the result is not the fake Google\'s')
  step('the agent\'s held request returned the result of the send')
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(`e2e send: ${error instanceof Error ? error.message : 'failed'}`)
    process.exit(1)
  },
)
