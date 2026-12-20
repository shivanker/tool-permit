// Signs a recorded request again, as AWS does when it receives one: from the
// bytes on the wire and the secret alone, by AWS's description of Signature
// Version 4, and without the signer that src/execute/sign.ts uses.

import { createHash, createHmac } from 'node:crypto'
import type { RecordedApiRequest } from './server.ts'

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const hmac = (key: string | Buffer, text: string) => createHmac('sha256', key).update(text, 'utf8').digest()
/** Every byte escaped but the unreserved characters. */
const escape = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export interface AwsCheck {
  accessKeyId: string
  region: string
  service: string
  signedHeaders: string[]
  /** Whether the signature is the one AWS would compute, and the body's hash is the one sent. */
  valid: boolean
}

export function checkAwsSignature(request: RecordedApiRequest, secretAccessKey: string): AwsCheck {
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
    request.headers.authorization ?? '',
  )
  if (match === null) throw new Error('no AWS signature')
  const [, accessKeyId, day, region, service, names, signature] = match as unknown as [string, string, string, string, string, string, string]
  const [path, query = ''] = request.target.split('?') as [string, string?]
  const canonicalPath = path
    .split('/')
    // S3 reads the key and escapes it once; the others escape the path as it came.
    .map((segment) => escape(service === 's3' ? decodeURIComponent(segment) : segment))
    .join('/')
  const pairs = query === '' ? [] : query.split('&').map((pair) => {
    const [name, ...value] = pair.split('=')
    return [escape(decodeURIComponent(name!)), escape(decodeURIComponent(value.join('=')))] as const
  })
  const signedHeaders = names.split(';')
  const bodyHash = sha256(request.body)
  const canonical = [
    request.method,
    canonicalPath,
    pairs.sort((a, b) => byText(a[0], b[0]) || byText(a[1], b[1])).map((pair) => pair.join('=')).join('&'),
    ...signedHeaders.map((name) => `${name}:${(request.headers[name] ?? '').trim().replace(/ +/g, ' ')}`),
    '',
    names,
    bodyHash,
  ].join('\n')
  const date = request.headers['x-amz-date'] ?? ''
  const toSign = ['AWS4-HMAC-SHA256', date, `${day}/${region}/${service}/aws4_request`, sha256(canonical)].join('\n')
  const key = [day, region, service, 'aws4_request'].reduce<string | Buffer>((last, part) => hmac(last, part), `AWS4${secretAccessKey}`)
  const valid = hmac(key, toSign).toString('hex') === signature && request.headers['x-amz-content-sha256'] === bodyHash && date.startsWith(day)
  return { accessKeyId, region, service, signedHeaders, valid }
}
