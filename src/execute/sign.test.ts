// Guarantee 40: an AWS request is signed as AWS's published test vector
// expects. That a signed request matches what goes on the wire is tested at
// the fake API (test/execute/api.test.ts).

import { expect, test } from 'vitest'
import type { NormalisedRequest } from '../core/request.ts'
import { signForAws } from './sign.ts'

const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }
const request: NormalisedRequest = { method: 'GET', host: 'example.amazonaws.com', path: '/', query: 'Param2=value2&Param1=value1', headers: {}, body: null }

test('AWS\'s test vector get-vanilla-query-order-key-case gives AWS\'s signature', async () => {
  const headers = await signForAws(request, { service: 'service', region: 'us-east-1' }, credentials, {
    signingDate: new Date('2015-08-30T12:36:00Z'),
    applyChecksum: false,
  })
  expect(headers).toEqual({
    'x-amz-date': '20150830T123600Z',
    authorization:
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, ' +
      'Signature=b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500',
  })
})

test('an escape that is not UTF-8 cannot be signed', async () => {
  await expect(signForAws({ ...request, query: 'a=%FF' }, { service: 'service', region: 'us-east-1' }, credentials)).rejects.toThrow()
})
