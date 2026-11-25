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
  /[\p{Cc}\p{Cf}\p{Variation_Selector}\u034f\u115f\u1160\u17b4\u17b5\u180e\u2028\u2029\u2800\u3164\uffa0]/u

// The brackets of a marker. When the text itself has one, it is shown as a
// code point too, so text can never look like a marker.
const MARKER_BRACKET = /[\u27e6\u27e7]/u

// Letters of the scripts that have letters that look like Latin ones, such
// as the Cyrillic а in "pаypal.com".
const LOOKALIKE = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}]/u

// A word: letters, digits and the characters of addresses and names. In
// raw JSON, the quotes split the keys from the values.
const WORD = /([\p{L}\p{M}\p{N}@._\/:+%-]+)/u

// A word in which look-alike letters are shown: it has Latin letters, or it
// looks like an address (a letter or digit, then @ . / or :, then another).
const ADDRESS_LIKE = /\p{Script=Latin}|[\p{L}\p{N}][@./:][\p{L}\p{N}]/u

function marker(char: string): string {
  const code = char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, '0')
  return `⟦U+${code}⟧`
}

/**
 * Shows the characters that the owner could not otherwise tell apart, as
 * their code points, so two different values never look the same:
 * - characters that show as nothing, or that reorder the text (bidirectional
 *   controls must not reorder what the owner reads);
 * - tabs, and spaces other than U+0020;
 * - spaces and line breaks at the start or the end;
 * - letters that are a styled form of another (fullwidth, mathematical);
 * - in a word with Latin letters, or a word that looks like an address,
 *   letters from scripts that have look-alikes of Latin letters;
 * - the brackets of a marker, so that text cannot imitate one.
 * Line breaks inside the text stay line breaks.
 */
export function reveal(text: string): string {
  const leading = /^\s*/u.exec(text)?.[0] ?? ''
  const rest = text.slice(leading.length)
  const trailing = /\s*$/u.exec(rest)?.[0] ?? ''
  const middle = rest.slice(0, rest.length - trailing.length)
  const shown = middle
    .split(WORD)
    .map((part, index) => {
      // With a capture group, `split` puts the words at the odd indexes.
      const lookalikes = index % 2 === 1 && ADDRESS_LIKE.test(part)
      return [...part].map((char) => shownChar(char, lookalikes)).join('')
    })
    .join('')
  return [...leading].map(marker).join('') + shown + [...trailing].map(marker).join('')
}

function shownChar(char: string, lookalikes: boolean): string {
  if (char === ' ' || char === '\n') return char
  if (/\s/u.test(char) || INVISIBLE.test(char) || MARKER_BRACKET.test(char)) return marker(char)
  // A compatibility form, such as a fullwidth or bold letter. Compared with
  // NFC, so that letters that only decompose (as in Devanagari) stay.
  if (/[\p{L}\p{N}]/u.test(char) && char.normalize('NFKC') !== char.normalize('NFC')) {
    return marker(char)
  }
  return lookalikes && LOOKALIKE.test(char) ? marker(char) : char
}

/** Whether `reveal` showed a character of this text as its code point. */
export function hasCodePoint(text: string): boolean {
  return /⟦U\+[0-9A-F]{4,6}⟧/.test(text)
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
    case 'shortened_call':
      if (action.method === 'resources/read') return 'read resource'
      if (action.name === null) return action.method
      return action.method === 'prompts/get' ? `get prompt ${action.name}` : action.name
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

/** A size such as "256 bytes", "4 KiB" or "1.9 MiB". */
export function byteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  const [value, unit] =
    bytes < 1024 * 1024 ? [bytes / 1024, 'KiB'] : [bytes / (1024 * 1024), 'MiB']
  return `${Number(value.toFixed(1))} ${unit}`
}

/** How much of a text tool-permit kept, such as "first 4 KiB of 1.9 MiB". */
function firstOf(kept: string, fullSize: number): string {
  const keptSize = new TextEncoder().encode(kept).length
  const [part, whole] = [byteSize(keptSize), byteSize(fullSize)]
  // Two sizes that round to the same words would look like nothing was cut.
  return part === whole
    ? `first ${keptSize} bytes of ${fullSize} bytes`
    : `first ${part} of ${whole}`
}

const CUT = 'a rule refused this, so tool-permit kept only the start'
const AS_TEXT = 'a rule refused this, so tool-permit kept it as text'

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
  // These labels are markers, which no argument name can imitate.
  const label =
    argument.key === null ? '⟦all arguments⟧' : argument.key === '' ? '⟦no name⟧' : reveal(argument.key)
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
  // The labels are tool-permit's own, or names that are revealed already.
  return rawFieldsOf(action).map((field) => ({ ...field, text: reveal(field.text) }))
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
      if (action.id !== null) {
        const size = action.id_size
        fields.push(
          size === null
            ? plain('JSON-RPC id', action.id)
            : plain(`JSON-RPC id (${firstOf(action.id, size)})`, action.id, CUT),
        )
      }
      if (action.params !== null) {
        const what = action.method === ':reply' ? (action.part ?? 'result or error') : 'params'
        const size = action.params_size
        fields.push(
          size === null
            ? plain(`${what} (raw JSON)`, action.params)
            : plain(`${what} (${firstOf(action.params, size)}, raw JSON)`, action.params, CUT),
        )
      }
      for (const extra of action.extras) {
        const place = extra.place === 'header' ? 'unknown header' : 'unknown _meta'
        if (extra.full_size === null) {
          fields.push(plain(`${place} ${reveal(extra.name)}`, extra.value))
        } else {
          // A marker, which no name can imitate, before the name.
          const cut = `⟦${firstOf(extra.name + extra.value, extra.full_size)}⟧`
          fields.push(plain(`${place} ${cut} ${reveal(extra.name)}`, extra.value, CUT))
        }
      }
      if (action.extras_omitted > 0) {
        fields.push(
          plain(
            '⟦more unknown entries⟧',
            `${action.extras_omitted} more unknown headers or _meta entries were not kept`,
            'a rule refused this message, so tool-permit kept only the first ones',
          ),
        )
      }
      return fields
    }
    case 'shortened_call': {
      const fields = [plain('method', action.method)]
      if (action.name !== null) {
        fields.push(plain(action.method === 'prompts/get' ? 'prompt' : 'tool', action.name))
      }
      // A call with many small arguments is kept as text, and can be whole.
      const whole = new TextEncoder().encode(action.params).length >= action.params_size
      fields.push(
        whole
          ? plain('params (raw JSON)', action.params, AS_TEXT)
          : plain(
              `params (${firstOf(action.params, action.params_size)}, raw JSON)`,
              action.params,
              CUT,
            ),
      )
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
