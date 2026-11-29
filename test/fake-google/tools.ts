// The tool list of the fake Gmail MCP server.
//
// send_message follows Google's reference page
// (https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/send_message):
// every input field, the descriptions in short, and the annotations. Google's
// real tools/list output is not published, so the JSON Schema below is our
// reading of the reference. reply and forward are here so that tests can show
// that tool-permit never lists or forwards them: they are not in the catalogue.

const address = { type: 'string', description: 'A plain email address, for example "user@example.com".' }

const attachment = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Output only. The ID of an external attachment.' },
    filename: { type: 'string', description: 'The name of the file, for example "invoice.pdf".' },
    mimeType: { type: 'string', description: 'The IANA media type. Defaults to "application/octet-stream".' },
    content: { type: 'string', format: 'byte', description: 'Required. The base64-encoded content.' },
    inline: { type: 'boolean', description: 'If true, the attachment is shown inside the HTML body.' },
  },
  required: ['content'],
}

/** Google's input schema of send_message. */
export const sendMessageInputSchema = {
  type: 'object',
  description: 'Request message for Send RPC.',
  properties: {
    to: { type: 'array', items: address, description: 'The primary recipients. Required if draftId is not provided.' },
    cc: { type: 'array', items: address, description: 'The carbon copy recipients.' },
    bcc: { type: 'array', items: address, description: 'The blind carbon copy recipients.' },
    subject: { type: 'string', description: 'The subject line of the email.' },
    body: { type: 'string', description: 'The plain text body. Do NOT format this field with Markdown.' },
    htmlBody: { type: 'string', description: 'The HTML content of the email.' },
    attachments: { type: 'array', items: attachment, description: 'At most 25MB in total.' },
    includeSignature: { type: 'boolean', description: "Whether to append the user's Gmail web signature." },
    draftId: { type: 'string', description: 'The ID of an existing draft to send. The other fields are then ignored.' },
    replyToMessageId: { type: 'string', description: 'The ID of the message to reply to.' },
    replyThreadId: { type: 'string', description: 'The ID of the thread to send this message in.' },
  },
}

/** The tools/list entries. `revision` changes send_message's description, for the "changed definition" switch. */
export function toolList(revision: number): Record<string, unknown>[] {
  const suffix = revision === 0 ? '' : ` (revision ${revision})`
  return [
    {
      name: 'send_message',
      title: 'Send message',
      description:
        "Sends a new email message immediately from the authenticated user's Gmail account. To send an existing " +
        'draft message, provide the draftId. To send a new message, provide recipients in to, cc, or bcc, a subject, ' +
        `and message content in body or htmlBody.${suffix}`,
      inputSchema: sendMessageInputSchema,
      annotations: {
        title: 'Send message',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: 'reply',
      title: 'Reply',
      description: 'Replies to a message in the authenticated user\'s mailbox.',
      inputSchema: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: 'The message to reply to.' },
          body: { type: 'string' },
          htmlBody: { type: 'string' },
          replyAll: { type: 'boolean' },
        },
        required: ['messageId'],
      },
      annotations: { title: 'Reply', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    {
      name: 'forward',
      title: 'Forward',
      description: 'Forwards a message from the authenticated user\'s mailbox.',
      inputSchema: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: 'The message to forward.' },
          to: { type: 'array', items: address },
          body: { type: 'string' },
        },
        required: ['messageId', 'to'],
      },
      annotations: { title: 'Forward', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
  ]
}

/** The tools that send something, and so ask for a confirmation. */
export const SENDING_TOOLS = new Set(['send_message', 'reply', 'forward'])
