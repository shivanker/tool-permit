// Tests of the connections that use a key: making one, its key and its rules.
import { describe, expect, test } from 'vitest'
import type { Connection } from '../src/api.ts'
import { Connections } from '../src/Connections.tsx'
import { button, choose, click, fakeApi, flush, githubConnection, render, signedIn, type } from './helpers.tsx'

/** The page with these connections. `routes` can change them. */
async function showPage(connections: Connection[], routes: Parameters<typeof fakeApi>[0] = {}) {
  const log = fakeApi({ 'GET /api/connections': () => ({ body: { connections } }), ...routes })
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
