// The recognition of "the connection was never made", from the error codes
// that node:http and node:https give. test/execute/transport.test.ts checks
// the same against real sockets; certificate errors cannot be made there
// without a certificate, so they are checked here with the codes Node uses.

import { describe, expect, test } from 'vitest'
import { isNotConnectedError } from './fetch.ts'

const nodeError = (code: string, message = code) => Object.assign(new Error(message), { code })

describe('isNotConnectedError', () => {
  test.each([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
  ])('%s means the connection was never made', (code) => {
    expect(isNotConnectedError(nodeError(code))).toBe(true)
    // Also when wrapped, as a library may wrap it.
    expect(isNotConnectedError(new Error('wrapped', { cause: nodeError(code) }))).toBe(true)
  })

  test.each(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED', 'EPROTO', 'ERR_SSL_WRONG_VERSION_NUMBER', 'UND_ERR_SOCKET', 'SOMETHING_NEW'])(
    '%s may come after the request was written',
    (code) => {
      expect(isNotConnectedError(nodeError(code))).toBe(false)
    },
  )

  test('an error without a code, or something that is not an error, is not recognised', () => {
    expect(isNotConnectedError(new Error('ECONNREFUSED'))).toBe(false)
    expect(isNotConnectedError({ code: 'ECONNREFUSED' })).toBe(false)
    expect(isNotConnectedError('ECONNREFUSED')).toBe(false)
    expect(isNotConnectedError(null)).toBe(false)
  })
})
