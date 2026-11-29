// Push. Guarantee 19: the text names the agent, the connection and the
// tool, never the arguments, an address or a result. A fake push service
// receives the messages (web-push still builds the real encrypted request,
// so bad keys or options would fail); no test sends a real push.

import { describe, expect, it } from 'vitest'
import { createLogger } from '../../src/core/log.ts'
import { type PushPayload as CorePushPayload, createNotifier } from '../../src/core/notify.ts'
import type { SendMessageArguments } from '../../src/core/catalogue.ts'
import type { MailArguments, PushPayload } from '../../src/decide/api-types.ts'
import { MAX_SUBSCRIPTIONS } from '../../src/decide/routes/push.ts'
import { testConfig } from '../helpers/config.ts'
import { FakePushService, fakeSubscription, json, makeHeldCall, sameSession, useApiFixture } from './fixture.ts'

const f = useApiFixture()

/** Distinct strings in every argument, to look for in the message. */
const MARKED_ARGS = {
  to: ['marked-recipient@example.org'],
  cc: ['marked-cc@example.org'],
  bcc: ['marked-bcc@example.org'],
  subject: 'MARKED-SUBJECT-7f3a',
  body: 'MARKED-BODY-91c2 with a code 123456',
}

async function subscribe(profile: 'alice' | 'bob') {
  const subscription = fakeSubscription()
  f.secrets.push(subscription.endpoint)
  const response = await f[profile].browser.request('POST', '/api/push/subscriptions', { body: subscription })
  expect(response.status).toBe(200)
  return subscription
}

async function clearSubscriptions() {
  await f.db.pool.query('DELETE FROM push_subscriptions')
}

describe('the message for a held call (guarantee 19)', () => {
  it('names the agent, the connection and the tool, and holds no argument, address or subject', async () => {
    await clearSubscriptions()
    const device = await subscribe('alice')
    for (const value of Object.values(MARKED_ARGS).flat()) f.secrets.push(value)
    const { call } = await makeHeldCall(f, 'alice', MARKED_ARGS)

    const received = f.push.received.length
    await f.notifier.notify('alice', call)
    const sent = f.push.received.slice(received)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.endpoint).toBe(device.endpoint)

    const payload = JSON.parse(sent[0]?.payload as string) as PushPayload
    expect(Object.keys(payload).sort()).toEqual(['body', 'title', 'url'])
    const text = `${payload.title} ${payload.body}`
    expect(text).toContain(call.agentName)
    expect(text).toContain(call.connectionName)
    expect(text).toContain('send_message')
    expect(payload.url).toBe(`/calls/${call.id}`)
    const whole = sent[0]?.payload as string
    for (const value of [...Object.values(MARKED_ARGS).flat(), 'owner@example.com', '123456']) {
      expect(whole).not.toContain(value)
    }
  })

  it('is sent with high urgency, a TTL of the call\'s lifetime, a timeout and the configured VAPID keys', async () => {
    await clearSubscriptions()
    await subscribe('alice')
    const { call } = await makeHeldCall(f, 'alice')
    const received = f.push.received.length
    await f.notifier.notify('alice', call)
    const options = f.push.received[received]?.options
    expect(options?.urgency).toBe('high')
    expect(options?.TTL).toBe(f.config.shared.callLifetimeSeconds)
    expect(options?.timeout).toBeGreaterThan(0)
    expect(options?.vapidDetails).toEqual({
      subject: f.config.shared.vapid?.subject,
      publicKey: f.config.shared.vapid?.publicKey,
      privateKey: f.config.shared.vapid?.privateKey,
    })
  })

  it('a subscription that the push service calls gone (404 or 410) is deleted; other failures keep it and are logged by status only', async () => {
    await clearSubscriptions()
    const gone410 = await subscribe('alice')
    const gone404 = await subscribe('alice')
    const broken = await subscribe('alice')
    const fine = await subscribe('alice')
    f.push.statuses.set(gone410.endpoint, 410)
    f.push.statuses.set(gone404.endpoint, 404)
    f.push.statuses.set(broken.endpoint, 500)
    const { call } = await makeHeldCall(f, 'alice')

    await f.notifier.notify('alice', call)
    const left = await f.db.pool.query<{ endpoint: string }>(`SELECT endpoint FROM push_subscriptions WHERE profile = 'alice'`)
    expect(left.rows.map((row) => row.endpoint).sort()).toEqual([broken.endpoint, fine.endpoint].sort())
    expect(f.logLines.some((line) => line.includes('"push_send_failed"') && line.includes('"status":500'))).toBe(true)
    expect(f.logLines.filter((line) => line.includes('"push_subscription_gone"'))).toHaveLength(2)
  })

  it('a send that hangs is given up after the deadline, and the others still go', async () => {
    await clearSubscriptions()
    const slow = await subscribe('alice')
    await subscribe('alice')
    f.push.hang.add(slow.endpoint)
    const { call } = await makeHeldCall(f, 'alice')
    const started = Date.now()
    await f.notifier.notify('alice', call)
    // The fixture's notifier has a deadline of 200 ms.
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(f.logLines.some((line) => line.includes('"push_send_failed"') && line.includes('"PushTimeout"'))).toBe(true)
    expect(f.logLines.some((line) => line.includes('"push_sent"') && line.includes('"sent":1'))).toBe(true)
  })

  it('a failure of the sender itself is logged and never thrown', async () => {
    await clearSubscriptions()
    await subscribe('alice')
    const notifier = createNotifier(f.deps, {
      send: async () => {
        throw new Error('the push library broke')
      },
    })
    const { call } = await makeHeldCall(f, 'alice')
    await expect(notifier.notify('alice', call)).resolves.toBeUndefined()
    await expect(notifier.sendTest('alice')).resolves.toBe(0)
  })

  it('without VAPID keys nothing is sent and nothing fails', async () => {
    await clearSubscriptions()
    await subscribe('alice')
    const config = testConfig(f.db.url)
    expect(config.shared.vapid).toBeNull()
    const push = new FakePushService()
    const notifier = createNotifier({ config: config.shared, pool: f.db.pool, log: createLogger(() => {}) }, { send: push.send })
    const { call } = await makeHeldCall(f, 'alice')
    await expect(notifier.notify('alice', call)).resolves.toBeUndefined()
    await expect(notifier.sendTest('alice')).resolves.toBe(0)
    expect(push.received).toEqual([])
  })
})

describe('the push routes', () => {
  const alice = () => sameSession(f.alice, f.pushApp, f.config.shared.appOrigin)

  it('a subscription is stored for the profile; the same endpoint again changes its keys', async () => {
    await clearSubscriptions()
    const device = fakeSubscription()
    f.secrets.push(device.endpoint)
    const first = await alice().request('POST', '/api/push/subscriptions', { body: { ...device, expirationTime: null } })
    expect(first.status).toBe(200)
    expect(await json(first)).toEqual({ ok: true })
    const newKeys = fakeSubscription().keys
    expect((await alice().request('POST', '/api/push/subscriptions', { body: { endpoint: device.endpoint, keys: newKeys } })).status).toBe(200)
    const rows = await f.db.pool.query('SELECT profile, p256dh, auth FROM push_subscriptions WHERE endpoint = $1', [device.endpoint])
    expect(rows.rows).toEqual([{ profile: 'alice', p256dh: newKeys.p256dh, auth: newKeys.auth }])
  })

  it('the endpoint must be an https URL, and the keys base64url', async () => {
    const { keys } = fakeSubscription()
    for (const endpoint of ['http://push.example.test/x', 'javascript:alert(1)', 'not a url', 'https://user:pw@push.example.test/x', '']) {
      const response = await alice().request('POST', '/api/push/subscriptions', { body: { endpoint, keys } })
      expect({ endpoint, status: response.status }).toEqual({ endpoint, status: 400 })
    }
    const badKeys = await alice().request('POST', '/api/push/subscriptions', {
      body: { endpoint: 'https://push.example.test/k', keys: { p256dh: 'has spaces', auth: 'x' } },
    })
    expect(badKeys.status).toBe(400)
  })

  it(`a profile has at most ${MAX_SUBSCRIPTIONS} devices`, async () => {
    await clearSubscriptions()
    for (let i = 0; i < MAX_SUBSCRIPTIONS; i++) await subscribe('alice')
    const device = fakeSubscription()
    const response = await alice().request('POST', '/api/push/subscriptions', { body: device })
    expect(response.status).toBe(409)
    expect((await json(response)).code).toBe('too_many_subscriptions')
  })

  it('unsubscribing deletes the profile\'s row', async () => {
    await clearSubscriptions()
    const device = await subscribe('alice')
    expect((await alice().request('DELETE', '/api/push/subscriptions', { body: { endpoint: device.endpoint } })).status).toBe(200)
    const rows = await f.db.pool.query('SELECT 1 FROM push_subscriptions WHERE endpoint = $1', [device.endpoint])
    expect(rows.rowCount).toBe(0)
  })

  it('the test route sends the test message to the profile\'s devices and says how many', async () => {
    await clearSubscriptions()
    await subscribe('alice')
    await subscribe('alice')
    const received = f.push.received.length
    const response = await alice().request('POST', '/api/push/test', { body: {} })
    expect(await json(response)).toEqual({ sent: 2 })
    const payloads = f.push.received.slice(received).map((push) => JSON.parse(push.payload) as PushPayload)
    expect(payloads).toHaveLength(2)
    expect(payloads[0]?.url).toBe('/')
  })

  it('through the real app without a fake sender, the test route with no devices sends nothing', async () => {
    await clearSubscriptions()
    expect(await json(await f.alice.browser.request('POST', '/api/push/test', { body: {} }))).toEqual({ sent: 0 })
  })
})

describe('types shared with the web app', () => {
  it('the core\'s push payload and the API\'s are the same shape, and MailArguments is the catalogue\'s send_message', () => {
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
    const payload: Same<CorePushPayload, PushPayload> = true
    const mail: Same<MailArguments, SendMessageArguments> = true
    expect([payload, mail]).toEqual([true, true])
  })
})
