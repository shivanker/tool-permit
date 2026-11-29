// Where Google's sign-in is. The catalogue (src/core/catalogue.ts) holds the
// tool server's URL; this file holds the exact URLs of Google's OAuth
// endpoints, which only the execute module talks to.
//
// They are pinned, not discovered: the guarded fetch (fetch.ts) sends the
// client secret, a code, a PKCE verifier or a refresh token only to the
// pinned token endpoint, and fetches keys only from the pinned key list. What
// discovery returns must name exactly these endpoints, or the sign-in fails.
//
// In tests, and in the Docker end-to-end test, everything points at
// test/fake-google instead, on the same paths. The configuration accepts that
// base URL only when the app runs on localhost (see src/config.ts).

/** Google's OAuth endpoints, each an exact URL. */
export interface GoogleEndpoints {
  /**
   * The authorization server, as an issuer URL. We name it ourselves instead
   * of taking it from the tool server's metadata, so a tool server cannot send
   * a sign-in to another authorization server.
   */
  authorizationServer: string
  /**
   * The discovery documents the SDK reads, in the order it tries them: the
   * RFC 8414 document (Google answers 404) and OpenID Connect's. GET only,
   * without credentials.
   */
  discoveryUrls: string[]
  /** Where the owner's browser goes to sign in. Never fetched by the server. */
  authorizationEndpoint: string
  /** The only URL that gets the client secret, a code, a verifier or a refresh token. POST only. */
  tokenEndpoint: string
  /** The keys that sign the id_token. GET only, without credentials. */
  jwksUri: string
  /** The fake Google's origin in tests: the only origin allowed over plain http. Null in production. */
  testOrigin: string | null
  /**
   * The `iss` values an id_token may carry. Google documents both forms:
   * https://developers.google.com/identity/openid-connect/openid-connect#validatinganidtoken
   */
  idTokenIssuers: string[]
}

const GOOGLE_ISSUER = 'https://accounts.google.com'

/**
 * Google's endpoints, as its discovery document names them:
 * https://accounts.google.com/.well-known/openid-configuration
 */
const GOOGLE: Omit<GoogleEndpoints, 'testOrigin' | 'idTokenIssuers'> = {
  authorizationServer: GOOGLE_ISSUER,
  discoveryUrls: [`${GOOGLE_ISSUER}/.well-known/oauth-authorization-server`, `${GOOGLE_ISSUER}/.well-known/openid-configuration`],
  authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenEndpoint: 'https://oauth2.googleapis.com/token',
  jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
}

export function googleEndpoints(testGoogleBaseUrl: string | null): GoogleEndpoints {
  if (testGoogleBaseUrl === null) return { ...GOOGLE, testOrigin: null, idTokenIssuers: [GOOGLE_ISSUER, 'accounts.google.com'] }

  const base = new URL(testGoogleBaseUrl)
  const local = base.hostname === '127.0.0.1' || base.hostname === 'localhost'
  // http only on this machine; anything else must be https like Google.
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) {
    throw new Error('the test Google base URL must be https, or http on localhost')
  }
  // The SDK looks for discovery documents under the issuer's path; the fake
  // serves them at the root only.
  if (base.pathname !== '/' || base.search !== '' || base.hash !== '') throw new Error('the test Google base URL must be an origin')
  const issuer = base.origin
  // The fake's equivalents, each on its own path (see test/fake-google/server.ts).
  return {
    authorizationServer: issuer,
    discoveryUrls: [`${issuer}/.well-known/oauth-authorization-server`, `${issuer}/.well-known/openid-configuration`],
    authorizationEndpoint: `${issuer}/o/oauth2/v2/auth`,
    tokenEndpoint: `${issuer}/token`,
    jwksUri: `${issuer}/oauth2/v3/certs`,
    testOrigin: base.protocol === 'http:' ? base.origin : null,
    idTokenIssuers: [issuer],
  }
}

/**
 * Whether the authorization server's metadata, as discovery returned it,
 * names exactly the pinned endpoints. Anything else ends the sign-in.
 */
export function metadataMatches(endpoints: GoogleEndpoints, metadata: unknown): boolean {
  if (typeof metadata !== 'object' || metadata === null) return false
  const named = metadata as Record<string, unknown>
  return (
    named.issuer === endpoints.authorizationServer &&
    named.authorization_endpoint === endpoints.authorizationEndpoint &&
    named.token_endpoint === endpoints.tokenEndpoint &&
    named.jwks_uri === endpoints.jwksUri
  )
}
