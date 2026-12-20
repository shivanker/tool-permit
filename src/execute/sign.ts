// Signs a request for AWS (Signature Version 4) with AWS's own signer. Glue
// only: what the signer gets is what http.ts will write to the wire.

import { Hash } from '@smithy/hash-node'
import { SignatureV4 } from '@smithy/signature-v4'
import type { AwsSigning } from '../core/aws.ts'
import type { NormalisedRequest } from '../core/request.ts'

/**
 * The query as the signer takes it: the decoded pairs, the values of each
 * name in a list. It sorts and escapes them again itself. An object without a
 * prototype, so that no name finds an inherited property.
 */
function queryPairs(query: string): Record<string, string[]> {
  const pairs: Record<string, string[]> = Object.create(null)
  if (query === '') return pairs
  for (const pair of query.split('&')) {
    const mark = pair.indexOf('=')
    const name = decodeURIComponent(mark === -1 ? pair : pair.slice(0, mark))
    pairs[name] = [...(pairs[name] ?? []), mark === -1 ? '' : decodeURIComponent(pair.slice(mark + 1))]
  }
  return pairs
}

/**
 * S3 signs the path with everything but unreserved characters escaped once,
 * also where the wire has the character itself (`$`, `:`). Every other
 * service signs the wire's path escaped once more, which the signer does.
 */
const s3Path = (path: string): string =>
  path
    .split('/')
    .map((segment) => encodeURIComponent(decodeURIComponent(segment)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/')

/**
 * The request's headers with those of the signature: `authorization`,
 * `x-amz-date` and `x-amz-content-sha256`. `host` is signed but not among
 * them: Node writes it from the URL. Throws for an escape that is not UTF-8,
 * which cannot be signed.
 */
export async function signForAws(
  request: NormalisedRequest,
  signing: AwsSigning,
  credentials: { accessKeyId: string; secretAccessKey: string },
  /** Only for AWS's published test vector, which has a fixed date and no checksum header. */
  vector: { signingDate?: Date; applyChecksum?: boolean } = {},
): Promise<Record<string, string>> {
  const isS3 = signing.service === 's3'
  const signer = new SignatureV4({
    ...signing,
    credentials,
    sha256: Hash.bind(null, 'sha256'),
    uriEscapePath: !isS3,
    applyChecksum: vector.applyChecksum ?? true,
  })
  const signed = await signer.sign(
    {
      method: request.method,
      protocol: 'https:',
      hostname: request.host,
      path: isS3 ? s3Path(request.path) : request.path,
      query: queryPairs(request.query),
      headers: { ...request.headers, host: request.host },
      body: request.body ?? undefined,
    },
    vector.signingDate === undefined ? {} : { signingDate: vector.signingDate },
  )
  const { host: _host, ...headers } = signed.headers
  return headers
}
