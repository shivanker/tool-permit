import type { Argument, ToolRequest } from './api'

/** What the request does, for example `gmail.send_email`. */
export function target(request: ToolRequest): string {
  const action = request.action
  const name =
    action.kind === 'call_tool' ? action.tool : action.kind === 'message' ? action.method : 'read resource'
  return request.server ? `${request.server}.${name}` : name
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

/** How the card shows one argument. */
export interface ShownArgument {
  label: string
  text: string
  /**
   * A mark next to the text. Every value that is not a string has one: its
   * type. So the string "false" and the boolean false look different.
   */
  tag: string | null
}

/**
 * Shows an argument. `text` goes through unchanged: the browser must not
 * parse it, because a JavaScript number cannot hold every number that an
 * agent can send.
 */
export function shownArgument(argument: Argument): ShownArgument {
  const label = argument.key === '' ? '(all arguments)' : argument.key
  if (argument.kind === 'string') {
    // An empty string has no text to see.
    return { label, text: argument.text, tag: argument.text === '' ? 'empty string' : null }
  }
  return { label, text: argument.text, tag: argument.kind }
}
