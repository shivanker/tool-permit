// The catalogue: which kinds of connection exist, and which of their tools
// agents can see. It is code, not a table. A tool of a tool server that is not
// listed here does not exist for agents.
//
// Each tool has our own input schema, which is narrower than the tool
// server's. The schema is strict: a field that it does not name is refused.
// So `send_message` here is sending by value only. A draft id, a reply id, an
// HTML body or an attachment is an unknown field. See docs/design.md.
//
// Two sorts of kind, told apart by `auth`. An `oauth` kind is a tool server
// where the owner signs in. A `key` kind is a service's HTTP API, used with a
// key that the owner stores; it has one tool of our own, `request`
// (src/core/request.ts).

import * as z from 'zod'
import type { SharedConfig } from '../config.ts'
import { type CachedTool, toolDefinitionHash } from './hash.ts'
import type { Match } from './patterns.ts'
import { type NormalisedRequest, REQUEST_TOOL, type RequestShape, isHostOf, parseRequest, requestSchema } from './request.ts'

/**
 * A plain address such as user@example.com: one `@`, a non-empty local part,
 * and a domain of at least two non-empty labels; no white space and none of
 * the characters that start a display name, a group, a quoted part or a
 * second address.
 *
 * The check must take time in proportion to the length, because it runs on
 * the one thread that serves everyone: no two repetitions in the expression
 * can match the same character (the local part has no `@`, a domain label no
 * `.`), so a failed match never retries a split. And an address over 254
 * characters is refused before the expression runs (`abort` stops the checks
 * after it), so an address is never longer than that when it is matched.
 */
const ADDRESS = /^[^\s<>()[\],;:"\\@]+@[^\s<>()[\],;:"\\@.]+(?:\.[^\s<>()[\],;:"\\@.]+)+$/
const address = z
  .string()
  .max(254, { abort: true })
  .regex(ADDRESS, 'must be a plain address such as user@example.com')

const MAX_RECIPIENTS = 100
const MAX_SUBJECT_CHARS = 998
const MAX_BODY_BYTES = 200 * 1024

const sendMessage = z
  .strictObject({
    to: z.array(address).min(1).max(MAX_RECIPIENTS).describe('Recipients. Plain addresses such as user@example.com.'),
    cc: z.array(address).max(MAX_RECIPIENTS).optional().describe('Cc recipients.'),
    bcc: z.array(address).max(MAX_RECIPIENTS).optional().describe('Bcc recipients.'),
    subject: z
      .string()
      .max(MAX_SUBJECT_CHARS)
      // A line break in a subject could start a new header.
      .regex(/^[^\r\n]*$/, 'must be one line')
      .describe('The subject line.'),
    body: z
      .string()
      .refine((text) => Buffer.byteLength(text, 'utf8') <= MAX_BODY_BYTES, 'must be at most 200 KiB')
      .describe('The message as plain text. Do not use Markdown or HTML.'),
  })
  .refine((value) => value.to.length + (value.cc?.length ?? 0) + (value.bcc?.length ?? 0) <= MAX_RECIPIENTS, {
    message: `at most ${MAX_RECIPIENTS} recipients in total`,
  })

export type SendMessageArguments = z.infer<typeof sendMessage>

export interface CatalogueTool {
  /** The tool's name at the tool server. */
  name: string
  /** What agents read in tools/list. */
  description: string
  /** Our input schema, as JSON Schema, for tools/list. */
  inputSchema: Record<string, unknown>
  /** Which card the approval app shows for a call of this tool. */
  card: 'mail' | 'request'
  /** Checks arguments against our schema. `error` is safe to show to the agent: it names fields, not values. */
  parse(args: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string }
}

export type KeyConnectionKind = 'github' | 'vercel' | 'cloudflare' | 'aws'
export type ConnectionKind = 'gmail' | KeyConnectionKind

interface AnyKind {
  label: string
  /** What `connections.url` holds: the tool server's MCP endpoint, or for a key kind the origin of its API. */
  url: string
  tools: CatalogueTool[]
}

/** A tool server where the owner signs in. */
export interface OAuthKind extends AnyKind {
  auth: 'oauth'
  kind: 'gmail'
  /** The OAuth scopes that a sign-in asks for. Exactly these, whatever the tool server suggests. */
  scopes: string[]
}

/** A service's HTTP API, used with a stored key. For `aws`, `url` is only a label: each request names its host. */
export interface KeyKind extends AnyKind, RequestShape {
  auth: 'key'
  kind: KeyConnectionKind
}

export type CatalogueKind = OAuthKind | KeyKind

function tool(name: string, description: string, schema: z.ZodType<Record<string, unknown>>): CatalogueTool {
  return {
    name,
    description,
    inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
    card: 'mail',
    parse(args) {
      const result = schema.safeParse(args)
      if (result.success) return { ok: true, value: result.data }
      // The path and the message of each problem, never the value.
      const problems = result.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`)
      return { ok: false, error: problems.slice(0, 5).join('; ') }
    },
  }
}

const gmailTools: CatalogueTool[] = [
  tool(
    'send_message',
    'Sends a new plain-text email from the owner\'s Gmail account. The owner reviews each message before it is sent, ' +
      'so this call can take a while. Only to, cc, bcc, subject and body are supported: no HTML, attachments, drafts or replies.',
    sendMessage,
  ),
]

const GMAIL_URL = 'https://gmailmcp.googleapis.com/mcp/v1'
const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.send', 'openid', 'email']

/** A key kind with its one tool. `service` and `hosts` are for the tool's description. */
function keyKind(entry: Omit<KeyKind, 'auth' | 'tools'>, service: string, hosts: string): KeyKind {
  const schema = requestSchema(entry)
  const credentials =
    entry.scheme === 'sigv4' ? 'tool-permit signs the request with the owner\'s key' : 'tool-permit adds the owner\'s credentials'
  const request: CatalogueTool = {
    name: REQUEST_TOOL,
    description:
      `Sends one HTTPS request to ${service}, at ${hosts}. ${credentials}: do not send an Authorization header or a key. ` +
      `The only headers you may set are ${entry.headers.join(', ')}. A redirect is not followed. ` +
      'The answer is the HTTP status, some of the headers, and at most 1 MiB of the body as text.',
    inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
    card: 'request',
    parse: (args) => parseRequest(entry, schema, args),
  }
  return { ...entry, auth: 'key', tools: [request] }
}

const KEY_KINDS: readonly KeyKind[] = [
  keyKind(
    {
      kind: 'github',
      label: 'GitHub',
      url: 'https://api.github.com',
      scheme: 'bearer',
      host: 'api.github.com',
      headers: ['accept', 'content-type', 'x-github-api-version'],
    },
    'the GitHub API',
    'api.github.com',
  ),
  keyKind(
    { kind: 'vercel', label: 'Vercel', url: 'https://api.vercel.com', scheme: 'bearer', host: 'api.vercel.com', headers: ['accept', 'content-type'] },
    'the Vercel API',
    'api.vercel.com',
  ),
  keyKind(
    {
      kind: 'cloudflare',
      label: 'Cloudflare',
      url: 'https://api.cloudflare.com',
      scheme: 'bearer',
      host: 'api.cloudflare.com',
      headers: ['accept', 'content-type'],
    },
    'the Cloudflare API',
    'api.cloudflare.com (its paths start with /client/v4/)',
  ),
  keyKind(
    { kind: 'aws', label: 'AWS', url: 'https://amazonaws.com', scheme: 'sigv4', host: null, headers: ['accept', 'content-type', 'x-amz-target'] },
    'the API of one AWS service',
    '<service>.<region>.amazonaws.com (iam, sts, route53, cloudfront and organizations also at <service>.amazonaws.com)',
  ),
]

/**
 * The catalogue entry of a kind. In tests the URL of `gmail` points at
 * test/fake-google; the configuration accepts testGoogleBaseUrl only on
 * localhost.
 */
export function catalogueKind(kind: string, config: Pick<SharedConfig, 'testGoogleBaseUrl'>): CatalogueKind | null {
  if (kind === 'gmail') {
    return {
      auth: 'oauth',
      kind: 'gmail',
      label: 'Gmail',
      url: config.testGoogleBaseUrl === null ? GMAIL_URL : `${config.testGoogleBaseUrl}/mcp/v1`,
      scopes: GMAIL_SCOPES,
      tools: gmailTools,
    }
  }
  return KEY_KINDS.find((item) => item.kind === kind) ?? null
}

/**
 * The origin that a request of a key kind to `host` goes to, or null if this
 * kind does not send to that host: then nothing may be sent. In tests it is
 * the fake API's, and the real host name goes into the Host header.
 */
export function apiOrigin(kind: KeyKind, host: string, config: Pick<SharedConfig, 'testApiBaseUrl'>): string | null {
  if (!isHostOf(kind, host)) return null
  return config.testApiBaseUrl ?? `https://${host}`
}

/**
 * What `connections.tools` holds for a key kind. No tool server defines its
 * tool, so this is our own definition, with its hash.
 */
export function keyKindTools(kind: KeyKind): CachedTool[] {
  return kind.tools.map(({ name, description, inputSchema }) => {
    const definition = { name, description, inputSchema }
    return { name, hash: toolDefinitionHash(definition).toString('hex'), definition }
  })
}

/** The request in the arguments that `tool.parse` returned, or undefined if the tool is not `request`. */
export function requestOf(tool: CatalogueTool, value: Record<string, unknown>): NormalisedRequest | undefined {
  return tool.card === 'request' ? (value as NormalisedRequest) : undefined
}

/** A rule that a new connection of a key kind starts with, for all agents. The owner can change or delete it. */
export interface ShippedRule {
  tool: string
  match: Match
  action: 'deny'
  /** For the owner: what the rule stops. At most 200 characters. */
  note: string
}

const deny = (note: string, match: Match): ShippedRule => ({ tool: REQUEST_TOOL, match, action: 'deny', note })

/** A path in any case, with or without a slash at its end, in case the service reads those as the same. */
const anyCase = (path: string): string => `(?i)${path}/?`

/**
 * AWS services that choose the operation by `Action` take it from the query
 * or from the form body, at any place among the pairs: one rule for each.
 */
function denyActions(service: string, actions: string, note: string): ShippedRule[] {
  const host = `${service}\\.(.+\\.)?amazonaws\\.com`
  const pattern = `(?i)(.*&)?Action=(${actions})(&.*)?`
  return [deny(note, { host, query: pattern }), deny(note, { host, body: pattern })]
}

/** What is known to create or hand out a credential. Not complete: the limit that holds is the scope of the stored key. */
const SHIPPED_RULES: Record<KeyConnectionKind, readonly ShippedRule[]> = {
  github: [
    deny('Adds an SSH, GPG or signing key to the account.', { method: 'POST', path: anyCase('/user/(keys|gpg_keys|ssh_signing_keys)') }),
    // A repository also answers under its number.
    deny('Adds a deploy key to a repository.', { method: 'POST', path: anyCase('/(repos/[^/]+/[^/]+|repositories/[^/]+)/keys') }),
    deny('Creates a token or a configuration that registers or removes a runner.', {
      method: 'POST',
      path: anyCase('/.+/actions/runners/(registration-token|remove-token|generate-jitconfig)'),
    }),
    deny('Creates an installation token or a scoped token of an app.', {
      method: 'POST',
      path: anyCase('/(app/installations/[^/]+/access_tokens|applications/[^/]+/token/scoped)'),
    }),
  ],
  vercel: [
    deny('Creates a Vercel token.', { method: 'POST', path: anyCase('(/v[0-9]+)?/user/tokens') }),
    deny('Reads environment variables, which hold the projects\' secrets.', {
      method: 'GET',
      path: anyCase('(/v[0-9]+)?(/projects/[^/]+)?/env(/.*)?'),
    }),
  ],
  cloudflare: [
    deny('Creates an API token.', { method: 'POST', path: anyCase('/client/v4/(user|accounts/[^/]+)/tokens') }),
    deny('Rolls an API token, which gives its new value.', {
      method: 'PUT',
      path: anyCase('/client/v4/(user|accounts/[^/]+)/tokens/[^/]+/value'),
    }),
    deny('Creates an Access service token, or rotates its secret.', {
      method: 'POST',
      path: anyCase('/client/v4/(accounts|zones)/[^/]+/access/service_tokens(/[^/]+/rotate)?'),
    }),
    deny('Reads the token that runs a tunnel.', { method: 'GET', path: anyCase('/client/v4/accounts/[^/]+/cfd_tunnel/[^/]+/token') }),
  ],
  aws: [
    ...denyActions(
      'iam',
      'CreateAccessKey|CreateLoginProfile|UpdateLoginProfile|CreateServiceSpecificCredential|ResetServiceSpecificCredential|UploadSSHPublicKey',
      'Creates an access key, a password or another credential of a user.',
    ),
    ...denyActions('sts', 'AssumeRole[^&]*|GetSessionToken|GetFederationToken', 'Gives temporary credentials.'),
    ...denyActions('ec2', 'CreateKeyPair|GetPasswordData', 'Gives the private key or the password of an instance.'),
    deny('Gives the values stored in Secrets Manager.', {
      host: 'secretsmanager\\..+\\.amazonaws\\.com',
      headers: '(?i)(.*\\n)?x-amz-target: secretsmanager\\.(Batch)?GetSecretValue\\n.*',
    }),
  ],
}

/** The rules to make with a new connection of this kind, with `agent_id` null. None for a kind that signs in. */
export function shippedRules(kind: ConnectionKind): readonly ShippedRule[] {
  return kind === 'gmail' ? [] : SHIPPED_RULES[kind]
}

export function catalogueTool(kind: CatalogueKind, name: string): CatalogueTool | null {
  return kind.tools.find((item) => item.name === name) ?? null
}

/** The separator between a connection's name and a tool's name in the name that agents see. */
export const TOOL_NAME_SEPARATOR = '__'

/** The name that agents see: `<connection name>__<tool>`. A connection's name has no underscore. */
export function exposedToolName(connectionName: string, toolName: string): string {
  return `${connectionName}${TOOL_NAME_SEPARATOR}${toolName}`
}

/** Splits a name that agents use. Null if it is not of the form `<connection>__<tool>`. */
export function splitToolName(exposed: string): { connectionName: string; toolName: string } | null {
  const index = exposed.indexOf(TOOL_NAME_SEPARATOR)
  if (index <= 0) return null
  const connectionName = exposed.slice(0, index)
  const toolName = exposed.slice(index + TOOL_NAME_SEPARATOR.length)
  if (toolName === '' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(connectionName)) return null
  return { connectionName, toolName }
}
