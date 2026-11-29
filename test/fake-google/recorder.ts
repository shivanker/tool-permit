// A second listener on another origin that records every request it gets.
// Tests point the fake Google's redirects at it to prove that nothing, and in
// particular no token, follows a redirect there.

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Recorder {
  baseUrl: string
  requests: { method: string; path: string; headers: Record<string, string>; body: string }[]
  stop(): Promise<void>
}

export async function startRecorder(): Promise<Recorder> {
  const requests: Recorder['requests'] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value
    }
    requests.push({ method: req.method ?? 'GET', path: req.url ?? '/', headers, body: Buffer.concat(chunks).toString('utf8') })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"jsonrpc":"2.0","id":1,"result":{"resultType":"complete","content":[]}}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  // "localhost" rather than 127.0.0.1, so that it is another origin than the fake Google.
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://localhost:${port}`,
    requests,
    stop: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
