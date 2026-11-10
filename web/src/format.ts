import type { Action, Argument, ToolRequest } from './api'

/** The messages that have no method name: tool-permit gives them a key that starts with `:`. */
const SPECIAL_KEYS: Record<string, { name: string; hint: string }> = {
  ':stream': {
    name: 'open stream',
    hint: 'the agent opens a stream for messages from the tool server',
  },
  ':close-session': { name: 'close session', hint: 'the agent ends its session' },
  ':reply': { name: 'reply', hint: 'the agent answers a question of the tool server' },
  ':repeat-initialize': {
    name: 'initialize again',
    hint: 'the agent restarts a session that is already open. If you approve, calls still waiting in this session run on the new connection',
  },
}

/** What the request does, for example `gmail.send_email`. */
export function target(request: ToolRequest): string {
  const name = reveal(actionName(request.action))
  return request.server ? `${request.server}.${name}` : name
}

// Characters that show as nothing or that reorder the text around them:
// control and format characters (zero-width, bidirectional, tag characters),
// line separators, and characters that look like blank space or change the
// character before them without showing.
const INVISIBLE =
  /[\p{Cc}\p{Cf}\p{Variation_Selector}\u034f\u115f\u1160\u17b4\u17b5\u180e\u2028\u2029\u2800\u3164\uffa0]/gu

/**
 * Shows the characters that the owner could not otherwise see, as their code
 * points. Two values that differ only by such a character must not look the
 * same, and bidirectional controls must not reorder what the owner reads.
 */
export function reveal(text: string): string {
  return text.replace(INVISIBLE, (char) => {
    if (char === '\n' || char === '\t') return char
    const code = char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0')
    return `⟦U+${code}⟧`
  })
}

function actionName(action: Action): string {
  switch (action.kind) {
    case 'call_tool':
      return action.tool
    case 'read_resource':
      return 'read resource'
    case 'get_prompt':
      return `get prompt ${action.name}`
    case 'message':
      return SPECIAL_KEYS[action.method]?.name ?? action.method
    default:
      // A kind that this version of the app does not know.
      return unknownKind(action)
  }
}

/** The kind of an action that the types do not cover: the server is newer than this app. */
export function unknownKind(action: never): string {
  return String((action as { kind?: unknown }).kind)
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' })

/** A short age such as "3 min ago", from an RFC 3339 time. */
export function ago(time: string, now: number): string {
  // `now` updates every few seconds, so a new request can look a little
  // younger than zero. Show it as now.
  const seconds = Math.min(0, Math.round((Date.parse(time) - now) / 1000))
  const abs = Math.abs(seconds)
  if (abs < 45) return relative.format(seconds, 'second')
  if (abs < 45 * 60) return relative.format(Math.round(seconds / 60), 'minute')
  if (abs < 22 * 3600) return relative.format(Math.round(seconds / 3600), 'hour')
  return relative.format(Math.round(seconds / 86400), 'day')
}

export function dateTime(time: string): string {
  return new Date(time).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'medium',
  })
}

/**
 * Why a request has no result. agentgateway gives tool-permit the result of
 * a call only when it is a success, so "approved with no result" can mean
 * that the call failed: the history must not suggest that it is still
 * running, or that it did nothing.
 */
export function noResult(request: ToolRequest): string {
  if (request.status === 'pending') return 'The call waits for your decision.'
  if (request.status !== 'approved') return 'The tool did not run.'
  if (request.action.kind === 'message') {
    return 'tool-permit does not see the answer to a message like this one.'
  }
  return (
    'No result recorded. The tool may not have answered yet, or the answer was an error ' +
    'or over 2 MiB: agentgateway gives tool-permit only successful results, so the agent ' +
    'got that answer, and it is not recorded here.'
  )
}

/** A JSON value as readable text: strings as they are, other values as JSON. */
export function show(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

/** One labelled line on the card. */
export interface Field {
  label: string
  /** What the line is, when its label does not say. */
  hint?: string
  text: string
  /**
   * A mark next to the text. Every argument that is not a string has one: its
   * type. So the string "false" and the boolean false look different.
   */
  tag: string | null
}

/**
 * Shows an argument. `text` goes through unchanged: the browser must not
 * parse it, because a JavaScript number cannot hold every number that an
 * agent can send.
 */
export function shownArgument(argument: Argument): Field {
  const label =
    argument.key === null ? '(all arguments)' : argument.key === '' ? '(empty name)' : argument.key
  if (argument.kind === 'string') {
    // An empty string has no text to see.
    return { label, text: argument.text, tag: argument.text === '' ? 'empty string' : null }
  }
  return { label, text: argument.text, tag: argument.kind }
}

function plain(label: string, text: string, hint?: string): Field {
  return { label, text, tag: null, hint }
}

/**
 * The lines of the card for an action, in the order the owner reads them:
 * what is asked, then the answers and the state of a retry, then everything
 * that tool-permit does not know. All of it is text, shown as text.
 */
export function fieldsOf(action: Action): Field[] {
  return rawFieldsOf(action).map((field) => ({
    ...field,
    label: reveal(field.label),
    text: reveal(field.text),
  }))
}

function rawFieldsOf(action: Action): Field[] {
  switch (action.kind) {
    case 'call_tool':
      return [...action.arguments.map(shownArgument), ...retryFields(action)]
    case 'read_resource':
      return [plain('uri', action.uri), ...retryFields(action)]
    case 'get_prompt':
      return [
        plain('prompt', action.name),
        ...action.arguments.map(shownArgument),
        ...retryFields(action),
      ]
    case 'message': {
      const fields = [plain('method', action.method, SPECIAL_KEYS[action.method]?.hint)]
      if (action.id !== null) fields.push(plain('JSON-RPC id', action.id))
      if (action.params !== null) {
        const what = action.method === ':reply' ? (action.part ?? 'result or error') : 'params'
        fields.push(plain(`${what} (raw JSON)`, action.params))
      }
      for (const extra of action.extras) {
        const place = extra.place === 'header' ? 'unknown header' : 'unknown _meta'
        fields.push(plain(`${place} ${extra.name}`, extra.value))
      }
      return fields
    }
    default:
      return []
  }
}

/** The lines for a call that retries after the tool server asked for input. */
function retryFields(action: {
  input_responses: string | null
  request_state: string | null
}): Field[] {
  const fields: Field[] = []
  if (action.input_responses !== null) {
    fields.push(
      plain(
        'inputResponses',
        action.input_responses,
        'the agent’s answers to the tool server’s questions (raw JSON)',
      ),
    )
  }
  if (action.request_state !== null) {
    fields.push(plain('requestState', action.request_state, 'opaque text from the tool server'))
  }
  return fields
}
