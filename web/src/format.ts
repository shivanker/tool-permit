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
    hint: 'the agent starts a session on a session that is already open',
  },
}

/** What the request does, for example `gmail.send_email`. */
export function target(request: ToolRequest): string {
  const name = actionName(request.action)
  return request.server ? `${request.server}.${name}` : name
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
  const label = argument.key === '' ? '(all arguments)' : argument.key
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
