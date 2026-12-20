// A fake of the services behind API connections (GitHub, Vercel, Cloudflare,
// AWS), on one 127.0.0.1 origin. The server under test sends there when
// TEST_API_BASE_URL names it, with the real host name in the Host header.
//
// It knows no service's API: it records every request as it came, so a test
// can compare it with what the owner approved, and answers what the switches
// say.

import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** A request as the fake received it. */
export interface RecordedApiRequest {
  method: string
  host: string
  /** The request target as it was on the wire: the path and the query, nothing decoded. */
  target: string
  /** Header names in lower case. */
  headers: Record<string, string>
  body: string
}

/** Switches that a test sets on `fake.switches`. `reset()` puts them back. */
export interface FakeApiSwitches {
  status: number
  headers: Record<string, string>
  body: string | Buffer
  /**
   * `redirect`: a 302 to `redirectTo`. `echo_authorization`: the request's
   * Authorization header in a header and in the body, after `body`.
   * `slow_body`: `body`, then a byte every 20 ms, without an end.
   * `endless_body`: 64 KiB chunks without an end. `hang`: no answer at all.
   * `drop_before_status`: the connection is closed instead of an answer.
   * `drop_after_status`: the status, the headers and `body` as a part of a
   * longer one, then the connection is closed. `not_http`: some other
   * protocol's greeting.
   */
  answer:
    | 'normal'
    | 'redirect'
    | 'echo_authorization'
    | 'slow_body'
    | 'endless_body'
    | 'hang'
    | 'drop_before_status'
    | 'drop_after_status'
    | 'not_http'
  redirectTo: string
}

const DEFAULTS: FakeApiSwitches = {
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: '{"ok":true}',
  answer: 'normal',
  redirectTo: 'http://127.0.0.1:1/elsewhere',
}

export interface FakeApi {
  baseUrl: string
  requests: RecordedApiRequest[]
  switches: FakeApiSwitches
  /** Forgets the requests and puts the switches back. */
  reset(): void
  stop(): Promise<void>
}

/** Writes `chunk` every `ms` until the client goes away. */
function keepWriting(res: ServerResponse, chunk: string, ms: number): void {
  const timer = setInterval(() => res.write(chunk), ms)
  res.on('close', () => clearInterval(timer))
}

export async function startFakeApi(): Promise<FakeApi> {
  const requests: RecordedApiRequest[] = []
  const switches: FakeApiSwitches = { ...DEFAULTS }
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers[name] = String(value)
    requests.push({
      method: req.method ?? '',
      host: headers.host ?? '',
      target: req.url ?? '',
      headers,
      body: Buffer.concat(chunks).toString('utf8'),
    })

    const { status, body, answer } = switches
    switch (answer) {
      case 'hang':
        return
      case 'drop_before_status':
        req.socket.destroy()
        return
      case 'not_http':
        req.socket.end('220 mail.example.test ESMTP\r\n')
        return
      case 'redirect':
        res.writeHead(302, { location: switches.redirectTo })
        res.end()
        return
      case 'echo_authorization': {
        const echoed = headers.authorization ?? ''
        res.writeHead(status, { ...switches.headers, etag: echoed, 'x-echo': echoed })
        res.end(Buffer.concat([Buffer.from(body), Buffer.from(echoed)]))
        return
      }
      case 'slow_body':
        res.writeHead(status, switches.headers)
        res.write(body)
        keepWriting(res, '.', 20)
        return
      case 'endless_body':
        res.writeHead(status, switches.headers)
        keepWriting(res, 'x'.repeat(64 * 1024), 1)
        return
      case 'drop_after_status':
        res.writeHead(status, { ...switches.headers, 'content-length': String(Buffer.byteLength(body) + 100) })
        res.write(body, () => setTimeout(() => req.socket.destroy(), 20))
        return
      case 'normal':
        res.writeHead(status, switches.headers)
        res.end(body)
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    switches,
    reset: () => {
      requests.length = 0
      Object.assign(switches, DEFAULTS)
    },
    stop: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
