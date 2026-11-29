// The container's health check: GET /api/health on the app host name.
//
// The server refuses a request whose Host is not the app's or the agents'
// host name, so the request names the app's host name from APP_ORIGIN.
// Plain JavaScript and node:http (fetch does not let a request set Host).

import { request } from 'node:http'

const host = new URL(process.env.APP_ORIGIN ?? 'http://localhost').host
const req = request(
  { host: '127.0.0.1', port: Number(process.env.PORT ?? 8080), path: '/api/health', headers: { host }, timeout: 4000 },
  (res) => {
    res.resume()
    process.exit(res.statusCode === 200 ? 0 : 1)
  },
)
req.on('timeout', () => req.destroy())
req.on('error', () => process.exit(1))
req.end()
