// The catalogue: which kinds of connection exist, and which of their tools
// agents can see. It is code, not a table. A tool of a tool server that is not
// listed here does not exist for agents.
//
// Each tool has our own input schema, which is narrower than the tool
// server's. The schema is strict: a field that it does not name is refused.
// So `send_message` here is sending by value only. A draft id, a reply id, an
// HTML body or an attachment is an unknown field. See docs/design.md.

import * as z from 'zod'
import type { SharedConfig } from '../config.ts'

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
  card: 'mail'
  /** Checks arguments against our schema. `error` is safe to show to the agent: it names fields, not values. */
  parse(args: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string }
}

export type ConnectionKind = 'gmail'

export interface CatalogueKind {
  kind: ConnectionKind
  label: string
  /** The tool server's MCP endpoint. */
  url: string
  /** The OAuth scopes that a sign-in asks for. Exactly these, whatever the tool server suggests. */
  scopes: string[]
  tools: CatalogueTool[]
}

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

/**
 * The catalogue entry of a kind. In tests the URL points at test/fake-google;
 * the configuration accepts testGoogleBaseUrl only on localhost.
 */
export function catalogueKind(kind: string, config: Pick<SharedConfig, 'testGoogleBaseUrl'>): CatalogueKind | null {
  if (kind !== 'gmail') return null
  return {
    kind: 'gmail',
    label: 'Gmail',
    url: config.testGoogleBaseUrl === null ? GMAIL_URL : `${config.testGoogleBaseUrl}/mcp/v1`,
    scopes: GMAIL_SCOPES,
    tools: gmailTools,
  }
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
