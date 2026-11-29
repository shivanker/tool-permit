// A TLS server on 127.0.0.1 with a throwaway self-signed certificate, made
// at the start of the test with the openssl command line (the CI runners and
// the development machine have it); the key is never written to disk. No
// client trusts the certificate, so a handshake with this server fails at
// the certificate check, before a byte of a request can be sent.

import { execFileSync } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { createSecureContext, createServer } from 'node:tls'

export interface TlsServer {
  /** `https://127.0.0.1:<port>` */
  baseUrl: string
  /** TCP connections accepted. */
  connections: number
  /** Handshakes that finished. A request can only be read after one. */
  handshakes: number
  /** Bytes of application data received after a handshake. */
  bytes: number
  /** The server names that clients asked for in their handshake (SNI). */
  serverNames: string[]
  stop(): Promise<void>
}

export async function startSelfSignedTlsServer(): Promise<TlsServer> {
  const pem = execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-subj', '/CN=127.0.0.1', '-days', '1', '-keyout', '-', '-out', '-'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const key = /-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/.exec(pem)?.[0]
  const cert = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem)?.[0]
  if (key === undefined || cert === undefined) throw new Error('openssl made no certificate')
  const context = createSecureContext({ key, cert })

  const state = { connections: 0, handshakes: 0, bytes: 0, serverNames: [] as string[] }
  const server = createServer(
    {
      key,
      cert,
      SNICallback: (name, callback) => {
        state.serverNames.push(name)
        callback(null, context)
      },
    },
    (socket) => {
      state.handshakes += 1
      socket.on('data', (chunk: Buffer) => {
        state.bytes += chunk.length
      })
      socket.on('error', () => {})
    },
  )
  server.on('connection', () => {
    state.connections += 1
  })
  // A failed handshake is expected here; it must not crash the test.
  server.on('tlsClientError', () => {})
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    baseUrl: `https://127.0.0.1:${port}`,
    get connections() {
      return state.connections
    },
    get handshakes() {
      return state.handshakes
    },
    get bytes() {
      return state.bytes
    },
    get serverNames() {
      return state.serverNames
    },
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
