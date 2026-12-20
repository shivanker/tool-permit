// Tests of the connections that use a key: making one, its key and its rules.
import { describe, expect, test } from 'vitest'
import type { Connection, Rule } from '../src/api.ts'
import { Connections } from '../src/Connections.tsx'
import { button, choose, click, fakeApi, flush, githubConnection, render, signedIn, type } from './helpers.tsx'

const AGENTS = ['a1', 'a2'].map((id) => ({ id, name: `bot-${id}`, disabled: false, createdAt: new Date().toISOString(), grants: [] }))

/** The page with these connections and rules. */
async function showPage(connections: Connection[], routes: Parameters<typeof fakeApi>[0] = {}, rules: Rule[] = []) {
  const log = fakeApi({
    'GET /api/connections': { body: { connections } },
    'GET /api/rules': { body: { rules } },
    'GET /api/agents': { body: { agents: AGENTS } },
    ...routes,
  })
  const view = render(signedIn(<Connections />))
  await flush()
  return { ...view, log, changes: () => log.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path, r.body]) }
}

const field = (container: HTMLElement, name: string) => container.querySelector<HTMLInputElement>(`[name="${name}"]`)

test('each kind can be made', async () => {
  const { container, changes } = await showPage([], { 'POST /api/connections': { body: {} } })
  const kinds = [...container.querySelectorAll('select[aria-label="Kind"] option')].map((option) => option.getAttribute('value'))
  expect(kinds).toEqual(['gmail', 'github', 'vercel', 'cloudflare', 'aws'])
  await choose(container.querySelector('select[aria-label="Kind"]'), 'aws')
  await type(container.querySelector('#connection-name'), 'cloud')
  await click(button(container, 'Create'))
  expect(changes()).toEqual([['POST', '/api/connections', { kind: 'aws', name: 'cloud' }]])
})

describe('the key', () => {
  const KEY = 'github_pat_very_secret'

  test('a connection without a key says so and offers no sign-in; the fields are cleared after saving and the key is gone from the page', async () => {
    const { container, changes } = await showPage([githubConnection({ status: 'new', account: null, tools: [] })], {
      'PUT /api/connections/k1/key': { body: {} },
    })
    expect(container.querySelector('.card .head')?.textContent).toContain('needs a key')
    expect(button(container, 'Connect')).toBeUndefined()
    expect(field(container, 'token')?.type).toBe('password')

    await type(field(container, 'token'), ` ${KEY} `)
    await type(field(container, 'account'), 'bot')
    await click(button(container, 'Store the key'))
    expect(changes()).toEqual([['PUT', '/api/connections/k1/key', { token: KEY, account: 'bot' }]])
    // The fake still says "new", so the form is still there, and empty.
    expect(field(container, 'token')?.value).toBe('')
    expect(container.innerHTML).not.toContain(KEY)
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(KEY)
  })

  test('an AWS connection asks for the access key id and the secret, and leaves an empty label out', async () => {
    const aws = githubConnection({ kind: 'aws', url: 'https://amazonaws.com', status: 'new', account: null, tools: [] })
    const { container, changes } = await showPage([aws], { 'PUT /api/connections/k1/key': { body: {} } })
    expect(field(container, 'token')).toBeNull()
    for (const name of ['accessKeyId', 'secretAccessKey']) expect(field(container, name)?.type).toBe('password')
    await type(field(container, 'accessKeyId'), 'AKIA0000000000000000')
    await type(field(container, 'secretAccessKey'), 'the/secret')
    await click(button(container, 'Store the key'))
    expect(changes()).toEqual([
      ['PUT', '/api/connections/k1/key', { accessKeyId: 'AKIA0000000000000000', secretAccessKey: 'the/secret' }],
    ])
    expect(['accessKeyId', 'secretAccessKey'].map((name) => field(container, name)?.value)).toEqual(['', ''])
  })

  test('replacing a stored key warns that approved calls will fail, and closes the form after saving', async () => {
    const { container, changes } = await showPage([githubConnection()], { 'PUT /api/connections/k1/key': { body: {} } })
    expect(container.querySelector('.card .head')?.textContent).toContain('key stored')
    expect(field(container, 'token')).toBeNull()
    expect(container.textContent).not.toMatch(/approved under the old key/)
    await click(button(container, 'Replace the key…'))
    expect(container.textContent).toMatch(/Calls that were approved under the old key will fail/)
    // The label stays unless the owner changes it.
    expect(field(container, 'account')?.value).toBe('bot, o/r only')
    await type(field(container, 'token'), KEY)
    await click(button(container, 'Store the key'))
    expect(changes()).toEqual([['PUT', '/api/connections/k1/key', { token: KEY, account: 'bot, o/r only' }]])
    expect(field(container, 'token')).toBeNull()
    expect(container.innerHTML).not.toContain(KEY)
  })

  test('a refused key shows the reason', async () => {
    const error = 'this does not look like a key of this kind of connection'
    const { container } = await showPage([githubConnection({ status: 'new' })], {
      'PUT /api/connections/k1/key': { status: 400, body: { error, code: 'invalid_key' } },
    })
    await type(field(container, 'token'), KEY)
    await click(button(container, 'Store the key'))
    expect(container.querySelector('.error')?.textContent).toBe(error)
  })
})

describe('the rules of a connection', () => {
  const rule = (more: Partial<Rule> = {}): Rule => ({
    id: 'r1',
    agentId: null,
    connectionId: 'k1',
    tool: 'request',
    match: { method: 'POST', path: '(?i)/user/(keys|gpg_keys)/?' },
    action: 'deny',
    note: 'Adds an SSH key to the account.',
    ...more,
  })
  const rows = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('.rules li')]
  const patterns = (row: HTMLElement | undefined) =>
    [...(row?.querySelectorAll('.patterns > div') ?? [])].map((item) => [item.querySelector('dt')?.textContent, item.querySelector('dd')?.textContent])

  test('lists each rule of this connection with its action, its agent, its patterns and its note, also before a key is stored', async () => {
    const { container } = await showPage([githubConnection({ status: 'new', tools: [] })], {}, [
      rule(),
      rule({ id: 'r2', agentId: 'a2', match: { query: '', body: '<b>.*</b>' }, action: 'allow', note: null }),
      rule({ id: 'r3', match: null, action: 'ask', note: null }),
      rule({ id: 'r4', connectionId: 'another', note: 'Not here.' }),
    ])
    const [first, second, third, ...more] = rows(container)
    expect(more).toEqual([])
    expect(first?.querySelector('.row')?.textContent).toBe('All agentsDeny')
    expect(first?.textContent).toContain('Adds an SSH key to the account.')
    expect(patterns(first)).toEqual([['method', 'POST'], ['path', '(?i)/user/(keys|gpg_keys)/?']])
    expect(second?.querySelector('.row')?.textContent).toBe('bot-a2Allow')
    expect(patterns(second)).toEqual([['query', 'empty'], ['body', '<b>.*</b>']])
    expect(third?.textContent).toMatch(/All agentsAsk me.*Every request/)
    expect(container.textContent).not.toContain('Not here.')
  })

  test('a gmail connection has no such list', async () => {
    const { container } = await showPage([githubConnection({ kind: 'gmail', auth: 'oauth' })], {}, [rule()])
    expect(container.querySelector('.rules')).toBeNull()
  })

  test('a rule can be changed: the action, the patterns and the note', async () => {
    const { container, changes } = await showPage([githubConnection()], { 'PUT /api/rules/r1': { body: {} } }, [rule()])
    await click(button(container, 'Edit rule'))
    expect(container.textContent).toMatch(/must match the whole value/)
    // Which agent a rule is for does not change.
    expect(field(container, 'agent')).toBeNull()
    await choose(field(container, 'action'), 'ask')
    await type(field(container, 'method'), '')
    await type(field(container, 'path'), '/user/keys')
    await type(field(container, 'note'), '')
    await click(button(container, 'Save rule'))
    expect(changes()).toEqual([['PUT', '/api/rules/r1', { action: 'ask', match: { path: '/user/keys' }, note: null }]])
    expect(button(container, 'Save rule')).toBeUndefined()
  })

  test('saving a rule whose pattern is empty does not lose the pattern', async () => {
    const { container, changes } = await showPage([githubConnection()], { 'PUT /api/rules/r1': { body: {} } }, [
      rule({ match: { method: 'GET', query: '' }, action: 'allow', note: null }),
    ])
    await click(button(container, 'Edit rule'))
    await click(button(container, 'Save rule'))
    expect(changes()).toEqual([['PUT', '/api/rules/r1', { action: 'allow', match: { method: 'GET', query: '()' }, note: null }]])
  })

  test('a rule for every request keeps having no patterns', async () => {
    const { container, changes } = await showPage([githubConnection()], { 'PUT /api/rules/r1': { body: {} } }, [rule({ match: null })])
    await click(button(container, 'Edit rule'))
    expect(field(container, 'path')).toBeNull()
    await choose(field(container, 'action'), 'allow')
    await click(button(container, 'Save rule'))
    expect(changes()).toEqual([['PUT', '/api/rules/r1', { action: 'allow', match: null, note: 'Adds an SSH key to the account.' }]])
  })

  test('a rule can be added for one agent; a pattern the server refuses shows its error and keeps the form', async () => {
    const error = 'match.path: is not a pattern that RE2 accepts (look-around and back-references are not supported)'
    let answers = 0
    const { container, changes } = await showPage([githubConnection()], {
      'PUT /api/rules': () => (++answers === 1 ? { status: 400, body: { error, code: 'invalid_match' } } : { body: {} }),
    })
    await click(button(container, 'Add a rule'))
    expect(field(container, 'action')?.value).toBe('deny')
    await choose(field(container, 'agent'), 'a1')
    await choose(field(container, 'action'), 'allow')
    await type(field(container, 'path'), '/repos/(')
    await click(button(container, 'Save rule'))
    expect(container.querySelector('.rules .error')?.textContent).toBe(error)
    expect(field(container, 'path')?.value).toBe('/repos/(')

    await type(field(container, 'path'), '/repos/.*')
    await type(field(container, 'body'), '.*')
    await type(field(container, 'note'), 'Reads.')
    await click(button(container, 'Save rule'))
    const sent = { agentId: 'a1', connectionId: 'k1', tool: 'request', action: 'allow' }
    expect(changes()).toEqual([
      ['PUT', '/api/rules', { ...sent, match: { path: '/repos/(' }, note: null }],
      ['PUT', '/api/rules', { ...sent, match: { path: '/repos/.*', body: '.*' }, note: 'Reads.' }],
    ])
    expect(button(container, 'Save rule')).toBeUndefined()
  })

  test('a new rule without a pattern is not turned into one for every request', async () => {
    const { container, changes } = await showPage([githubConnection()], {
      'PUT /api/rules': { status: 400, body: { error: 'match: needs at least one of method, host', code: 'invalid_match' } },
    })
    await click(button(container, 'Add a rule'))
    await choose(field(container, 'action'), 'allow')
    await click(button(container, 'Save rule'))
    expect(changes()).toEqual([['PUT', '/api/rules', { agentId: null, connectionId: 'k1', tool: 'request', action: 'allow', match: {}, note: null }]])
    expect(container.querySelector('.rules .error')?.textContent).toMatch(/needs at least one/)
  })

  test('deleting a rule asks first', async () => {
    const { container, changes } = await showPage([githubConnection()], { 'DELETE /api/rules/r1': { body: {} } }, [rule()])
    await click(button(container, 'Delete rule…'))
    expect(changes()).toEqual([])
    await click(button(container, 'Delete rule'))
    expect(changes()).toEqual([['DELETE', '/api/rules/r1', {}]])
  })

  test('the action for the whole tool still sets the rule without patterns, and keeps its note', async () => {
    const { container, changes } = await showPage([githubConnection()], { 'PUT /api/rules': { body: {} } }, [
      rule(),
      rule({ id: 'r2', match: null, action: 'ask', note: 'Mine.' }),
    ])
    await choose(container.querySelector('select[aria-label="Rule for request"]'), 'deny')
    await flush()
    expect(changes()).toEqual([
      ['PUT', '/api/rules', { agentId: null, connectionId: 'k1', tool: 'request', match: null, action: 'deny', note: 'Mine.' }],
    ])
  })
})
