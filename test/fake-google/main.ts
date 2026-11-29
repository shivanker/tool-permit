// Runs the fake Google alone, for the Docker end-to-end test:
//
//   PORT=8090 node test/fake-google/main.ts
//
// HOST defaults to 127.0.0.1. PUBLIC_URL is the base URL that the server under
// test uses to reach it (in Compose, http://<service>:<port>); it is also the
// OAuth issuer. FAKE_GOOGLE_CLIENT_ID and
// FAKE_GOOGLE_CLIENT_SECRET set the OAuth client that it accepts; the server
// under test must use the same values as GOOGLE_CLIENT_ID and
// GOOGLE_CLIENT_SECRET. FAKE_GOOGLE_REDIRECT_URIS (comma-separated) are the
// client's registered redirect URIs, `<APP_ORIGIN>/oauth/callback` of the
// server under test; any other is refused at the authorize endpoint.

import { startFakeGoogle } from './server.ts'

const fake = await startFakeGoogle({
  port: Number(process.env.PORT ?? 8090),
  host: process.env.HOST ?? '127.0.0.1',
  publicUrl: process.env.PUBLIC_URL,
  clientId: process.env.FAKE_GOOGLE_CLIENT_ID ?? 'fake-client-id.apps.googleusercontent.com',
  clientSecret: process.env.FAKE_GOOGLE_CLIENT_SECRET ?? 'fake-client-secret',
  redirectUris: (process.env.FAKE_GOOGLE_REDIRECT_URIS ?? '').split(',').filter((uri) => uri !== ''),
})
// The secret is a test value, not a real one, but it is still not printed.
console.log(JSON.stringify({ event: 'fake_google_started', baseUrl: fake.baseUrl, clientId: fake.clientId }))

const stop = () => {
  fake.stop().then(() => process.exit(0))
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
