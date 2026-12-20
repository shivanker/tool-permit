// One call of a kind that uses a stored key: one HTTPS request to the
// service, sent once, and its answer as text. No second request of any kind:
// no retry after a 401, no redirect, no next page. See docs/design.md,
// "Running a call" under "API connections".
//
// Everything up to the dispatch mark (the key, the host, the signature) ends
// the call as `failed`: nothing was sent. After it, a connection that was
// never made is `failed` too, any HTTP answer is `succeeded`, whatever its
// status says, and all else is `unknown`.

import { awsSigning } from '../core/aws.ts'
import { apiOrigin, type KeyKind } from '../core/catalogue.ts'
import type { NormalisedRequest } from '../core/request.ts'
import type { ApiKeyInput, Outcome, ToolResult } from '../core/types.ts'
import type { ExecuteContext } from './context.ts'
import { isNotConnectedError } from './fetch.ts'
import { DeadlineError, type OnceProgress, sendOnce } from './http.ts'
import { signForAws } from './sign.ts'
import { readKey } from './vault.ts'

/** From the sending of the request to the last byte of the body that is read. */
const ANSWER_DEADLINE_MS = 60_000
const MAX_BODY_BYTES = 1024 * 1024

/**
 * The headers of an answer that an agent gets, in this order. Never
 * `location` (its URL may be signed), `set-cookie` or `www-authenticate`.
 */
const PASSED_HEADERS = [
  'content-type',
  'link',
  'etag',
  'last-modified',
  'retry-after',
  // Rate limits: GitHub and Vercel, then Cloudflare.
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'x-ratelimit-used',
  'x-ratelimit-resource',
  'ratelimit',
  'ratelimit-policy',
  // The request's id: GitHub, Vercel, Cloudflare, AWS.
  'x-github-request-id',
  'x-vercel-id',
  'cf-ray',
  'x-amzn-requestid',
  'x-amz-request-id',
  'x-amz-id-2',
]

const REMOVED = '[removed by tool-permit]'

export interface ApiCall {
  profile: string
  connectionId: string
  kind: KeyKind
  /** The connection's generation that the claim read. A key of another generation is not used. */
  generation: number
  /** The request exactly as approved. */
  request: NormalisedRequest
  /** The dispatch mark, awaited immediately before the request. false: nothing is sent. */
  beforeSend: () => Promise<boolean>
  /**
   * This process's clock at the end of the run, a little before the claim's
   * lease ends. The answer is read until then at the latest, so that a
   * request sent late in the run still has its outcome stored.
   */
  endsAt: number
}

export async function callApi(
  ctx: ExecuteContext,
  call: ApiCall,
  /** Tests pass a shorter one. */
  deadlineMs: number = ANSWER_DEADLINE_MS,
): Promise<Outcome> {
  const { profile, connectionId, request } = call
  const failed = (error: string): Outcome => ({ kind: 'failed', error })

  const stored = await readKey(ctx.pool, ctx.config.vaultKey, profile, connectionId)
  if (stored === null) return failed('no_key')
  if (stored.generation !== call.generation) return failed('generation_changed')
  const key = stored.value

  const origin = apiOrigin(call.kind, request.host, ctx.shared)
  if (origin === null) return failed('host_not_allowed')
  const url = new URL(`${origin}${request.path}${request.query === '' ? '' : `?${request.query}`}`)
  let headers: Headers
  try {
    headers = new Headers(await withCredentials(request, key))
  } catch {
    return failed('not_signed')
  }
  headers.set('user-agent', 'tool-permit')
  // Node writes Host from the URL. Only in tests, where the URL is the fake's, it is set here.
  if (ctx.shared.testApiBaseUrl !== null) headers.set('host', request.host)

  if (!(await call.beforeSend())) return failed('not_dispatched')

  const progress: OnceProgress = { connected: false }
  let response: Response
  try {
    response = await sendOnce(
      url,
      // The body is counted in readBody, which keeps what came before the limit.
      {
        method: request.method,
        headers,
        body: request.body,
        maxBytes: Number.POSITIVE_INFINITY,
        deadlineMs: Math.min(deadlineMs, call.endsAt - Date.now()),
        idleTimeout: false,
      },
      progress,
    )
  } catch (error) {
    return !progress.connected && isNotConnectedError(error) ? failed('connect_failed') : { kind: 'unknown', error: whyNoAnswer(error) }
  }
  const body = await readBody(response)
  ctx.log.info('execute.api_answered', { profile, connection: connectionId, http: response.status, bytes: body.bytes.byteLength, cut: body.cut })
  return { kind: 'succeeded', result: toResult(response, body, 'token' in key ? key.token : key.secretAccessKey), httpStatus: response.status }
}

/** The request's headers with the credentials: the token, or AWS's signature. */
async function withCredentials(request: NormalisedRequest, key: ApiKeyInput): Promise<Record<string, string>> {
  if ('token' in key) return { ...request.headers, authorization: `Bearer ${key.token}` }
  const signing = awsSigning(request.host)
  if (signing === null) throw new Error('not a host to sign for')
  return signForAws(request, signing, key)
}

/** The request may have been written, and no answer came that we can read. */
function whyNoAnswer(error: unknown): string {
  if (error instanceof DeadlineError) return 'timeout'
  // Node's HTTP parser refused the answer, or the Response constructor its status (outside 200 to 599).
  if (error instanceof RangeError || String((error as { code?: unknown } | null)?.code).startsWith('HPE_')) return 'bad_response'
  return 'connection_lost'
}

interface ReadBody {
  bytes: Buffer
  /** Why the rest of the body was not read, or null if all of it was. */
  cut: 'size' | 'time' | 'broken' | null
}

/** Reads the body until it ends, MAX_BODY_BYTES, or the request's deadline. Never throws: what came is kept. */
async function readBody(response: Response): Promise<ReadBody> {
  const chunks: Uint8Array[] = []
  let size = 0
  let cut: ReadBody['cut'] = null
  const reader = response.body?.getReader()
  try {
    for (let read = await reader?.read(); read !== undefined && !read.done; read = await reader?.read()) {
      chunks.push(read.value)
      size += read.value.byteLength
      if (size > MAX_BODY_BYTES) {
        cut = 'size'
        // Closes the connection.
        reader?.cancel().catch(() => {})
        break
      }
    }
  } catch (error) {
    cut = error instanceof DeadlineError ? 'time' : 'broken'
  }
  return { bytes: Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES), cut }
}

/** The answer as one text block. Its first line, `HTTP <status>`, is read by the owner's card. */
function toResult(response: Response, { bytes, cut }: ReadBody, secret: string): ToolResult {
  const lines = [`HTTP ${response.status}`]
  for (const name of PASSED_HEADERS) {
    const value = response.headers.get(name)
    if (value !== null) lines.push(`${name}: ${value.replaceAll(secret, REMOVED)}`)
  }
  lines.push('')
  try {
    // `stream` forgives a character that the cut went through, and nothing else.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cut !== null })
    lines.push(withoutSecret(text, secret, cut !== null))
  } catch {
    lines.push(`[tool-permit: the body is not UTF-8 text and is not shown; it has ${bytes.byteLength} bytes]`)
  }
  if (cut !== null) lines.push(`[tool-permit: the answer was cut after ${bytes.byteLength} bytes: ${cut}]`)
  const result: ToolResult = { content: [{ type: 'text', text: lines.join('\n') }] }
  if (response.status >= 400) result.isError = true
  return result
}

/**
 * The text without the stored key. A cut can go through the key: then the
 * beginning of it, at the end of the text, is removed too. Otherwise an agent
 * that can have a service echo the key at a place of its choice would get
 * all of it but the last character.
 */
function withoutSecret(text: string, secret: string, cut: boolean): string {
  const clean = text.replaceAll(secret, REMOVED)
  if (cut) {
    for (let length = secret.length - 1; length > 0; length--) {
      if (clean.endsWith(secret.slice(0, length))) return clean.slice(0, -length) + REMOVED
    }
  }
  return clean
}
