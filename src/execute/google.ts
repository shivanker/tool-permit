// Where Google's servers are. The catalogue (src/core/catalogue.ts) holds the
// tool server's URL; this file holds the hosts of Google's sign-in, which only
// the execute module talks to.
//
// In tests, and in the Docker end-to-end test, everything points at
// test/fake-google instead. The configuration accepts that base URL only when
// the app runs on localhost (see src/config.ts).

/** The OAuth hosts that the execute module may reach, and nothing else. */
export interface GoogleEndpoints {
  /**
   * The authorization server, as an issuer URL. We name it ourselves instead
   * of taking it from the tool server's metadata, so a tool server cannot send
   * a sign-in to another authorization server.
   */
  authorizationServer: string
  /** Whether an OAuth request (discovery, token, key list) may go to this URL. */
  oauthAllowed(url: URL): boolean
  /** The fake Google's origin in tests: the only origin allowed over plain http. Null in production. */
  testOrigin: string | null
  /**
   * The `iss` values an id_token may carry. Google documents both forms:
   * https://developers.google.com/identity/openid-connect/openid-connect#validatinganidtoken
   */
  idTokenIssuers: string[]
}

const GOOGLE_ISSUER = 'https://accounts.google.com'

export function googleEndpoints(testGoogleBaseUrl: string | null): GoogleEndpoints {
  if (testGoogleBaseUrl !== null) {
    const base = new URL(testGoogleBaseUrl)
    const local = base.hostname === '127.0.0.1' || base.hostname === 'localhost'
    // http only on this machine; anything else must be https like Google.
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) {
      throw new Error('the test Google base URL must be https, or http on localhost')
    }
    const issuer = testGoogleBaseUrl.replace(/\/+$/, '')
    return {
      authorizationServer: issuer,
      oauthAllowed: (url) => url.origin === base.origin,
      testOrigin: base.protocol === 'http:' ? base.origin : null,
      idTokenIssuers: [issuer],
    }
  }
  return {
    authorizationServer: GOOGLE_ISSUER,
    oauthAllowed: (url) =>
      // The discovery document and the authorize page.
      url.origin === 'https://accounts.google.com' ||
      // The token endpoint, for the code and for refreshes.
      url.origin === 'https://oauth2.googleapis.com' ||
      // The key list for the id_token, and nothing else on that host.
      (url.origin === 'https://www.googleapis.com' && url.pathname === '/oauth2/v3/certs'),
    testOrigin: null,
    idTokenIssuers: [GOOGLE_ISSUER, 'accounts.google.com'],
  }
}
