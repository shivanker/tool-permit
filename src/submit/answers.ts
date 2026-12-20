// Every text that an agent reads from the MCP endpoint, in one place.
//
// These are instructions to a language model, so they are plain sentences
// that say what is true and what to do next. Three rules:
// - Never claim that a call did not run unless that is certain (the store
//   says `pending`, `denied`, `expired` or `failed`, or no call was made),
//   and say only what is certain: a `pending` call may be approved while the
//   answer travels, and a `failed` call may have reached the tool server,
//   which did not perform it.
// - A receipt always says: do not call the tool again, call check_call.
// - Never echo the agent's arguments, and never name what exists to an agent
//   that may not see it (every kind of "not found" reads the same).
//
// The table of statuses and answers is in docs/design.md, "The MCP endpoint".

import { type Call, openCallResult } from '../core/calls.ts'
import type { CreateRefusal } from '../core/calls.ts'
import { REQUEST_TOOL } from '../core/request.ts'
import type { ToolResult } from '../core/types.ts'

/** The name of the built-in tool. */
export const CHECK_CALL = 'check_call'

/** A tool result that reports a problem. */
function errorResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

/** A normal tool result with one text block. */
function textResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }] }
}

/**
 * Marks an answer as one that belongs to a call, for a program that does not
 * read prose: the call's id, and its status as last read. A status that is not
 * final means a receipt.
 */
export const CALL_META = 'tool-permit/call'

function aboutCall(call: Call, answer: ToolResult): ToolResult {
  return { ...answer, _meta: { [CALL_META]: { id: call.id, status: call.status } } }
}

function checkCallLine(id: string): string {
  return `To get the outcome, call ${CHECK_CALL} with {"id": "${id}"}.`
}

// ---------------------------------------------------------------------------
// tools/list

/** Added to the description of every tool. `card` is the tool's: a `request` is often decided by a rule, a mail seldom. */
export function holdSentence(holdSeconds: number, card: 'mail' | 'request'): string {
  return (
    (card === 'request'
      ? `By the owner's rules, a call runs at once, is refused, or waits for the owner's approval, for up to ${holdSeconds} seconds. `
      : `Each call waits for the owner's approval, for up to ${holdSeconds} seconds. `) +
    `If the owner has not decided by then, the call returns a receipt with a call id instead of a result: ` +
    `then do not call this tool again for the same request, but call ${CHECK_CALL} with that id to get the outcome.`
  )
}

export function checkCallDescription(holdSeconds: number): string {
  return (
    `Gets the outcome of an earlier tool call that returned a receipt instead of a result. ` +
    `Pass the call id from the receipt. It waits up to ${holdSeconds} seconds for the outcome. ` +
    `If the call is still not finished, it returns another receipt; you may do other work and call ${CHECK_CALL} again later. ` +
    `It never sends a call a second time. If the owner approved the call and nothing is running it yet, ${CHECK_CALL} may start that one run.`
  )
}

export const CHECK_CALL_ID_DESCRIPTION = 'The call id from the receipt.'

// ---------------------------------------------------------------------------
// Refusals before a call exists. Nothing was stored and nothing ran.

/** The same text for a connection that does not exist, is not granted, is not connected, or a tool that is not offered. */
export const NO_SUCH_TOOL = errorResult(
  'There is no such tool. Nothing was stored and nothing ran. Use only the tools from the tool list.',
)

export function refusal(reason: CreateRefusal, detail: string | undefined): ToolResult {
  switch (reason) {
    case 'no_such_connection':
    case 'not_granted':
    case 'not_connected':
    case 'no_such_tool':
      return NO_SUCH_TOOL
    case 'invalid_arguments':
      return errorResult(
        `The arguments were refused, so nothing was stored and nothing ran. Problems: ${detail ?? 'the arguments do not match the input schema'}. ` +
          'Fix the arguments and call the tool again.',
      )
    case 'too_many_open_calls':
      return errorResult(
        'Too many of your calls are waiting for the owner or still running, so this call was refused. Nothing was stored and nothing ran. ' +
          `Wait for your earlier calls to finish (use ${CHECK_CALL} with their ids) before you make new ones.`,
      )
    case 'too_many_argument_bytes':
      return errorResult(
        'Your calls that are waiting for the owner or still running carry too much data, so this call was refused. Nothing was stored and nothing ran. ' +
          `Wait for your earlier calls to finish (use ${CHECK_CALL} with their ids) before you make new ones.`,
      )
    case 'no_such_agent':
    case 'agent_disabled':
      return errorResult('This agent is not allowed to make calls. Nothing was stored and nothing ran. Ask the user.')
  }
}

export const CHECK_CALL_BAD_ARGUMENTS = errorResult(
  `${CHECK_CALL} takes exactly one argument, {"id": "<call id>"}, with the id from a receipt.`,
)

/**
 * The store waits for any creation of this agent's that is still committing
 * before it says this (getAgentCall), so "no such call" is certain for this
 * agent, also for the id of an answer that said it was not certain whether a
 * call was stored. It is not certain for anyone else: a call of another
 * agent (another key) reads exactly like a missing one, and the same client
 * may come back with another key. So the permission to send again holds only
 * for the agent that got the "not certain" answer, for that exact id.
 */
export const NO_SUCH_CALL = errorResult(
  `There is no such call: no call with this id is stored for this agent (the agent key of this request). ` +
    `If an earlier answer to this same agent key said that it was not certain whether a call with exactly this id was stored, that call was not stored, and you may send it again. ` +
    'In every other case this answer does not mean that you may send a call again: ask the user before you do. ' +
    `Use ${CHECK_CALL} only with an id from a receipt that you got yourself.`,
)

/** check_call could not read the call. It says nothing about the call itself. */
export const CHECK_CALL_UNAVAILABLE = errorResult(
  `tool-permit could not read the call because of an internal error. This says nothing about whether the call ran. Call ${CHECK_CALL} again later.`,
)

/** An error before a call was created: it is certain that nothing ran. */
export const FAILED_BEFORE_CALL = errorResult(
  'tool-permit could not process this request because of an internal error. Nothing was stored and nothing ran. You may try again later.',
)

/**
 * The database's answer to the commit of a new call was lost: the call may or
 * may not be stored. check_call settles it, but only for the same agent key
 * (see NO_SUCH_CALL).
 */
export function notCertainIfStored(id: string): ToolResult {
  const answer = errorResult(
    `tool-permit lost the database's answer while it stored this call, so it is not certain whether the call was stored. ` +
      `Do not send it again yet. Call id: ${id}. Call ${CHECK_CALL} with {"id": "${id}"}, with the same agent key as this request: ` +
      'if it answers that there is no such call, the call was not stored and you may send it again; otherwise it gives the outcome. ' +
      `If you cannot call ${CHECK_CALL} with the same agent key (for example because your connection to tool-permit now uses another key), ask the user before you send the call again.`,
  )
  // No status is known. `uncertain` tells a program to ask check_call, as the text tells a model.
  return { ...answer, _meta: { [CALL_META]: { id, status: 'uncertain' } } }
}

/** An error after a call was created: it may be anywhere in its life, so the agent must not repeat it. `call` is as last read. */
export function failedAfterCall(call: Call): ToolResult {
  return aboutCall(
    call,
    errorResult(
      `tool-permit had an internal error while it handled this call, so its state is not known here. It may or may not run. ` +
        `Do not call the tool again for this request. Call id: ${call.id}. ${checkCallLine(call.id)}`,
    ),
  )
}

// ---------------------------------------------------------------------------
// Answers by status

/** The receipt for a call that is not final. A normal result, not an error. */
function receipt(call: Call, exposedName: string): ToolResult {
  if (call.status === 'pending') {
    return textResult(
      `At the last check, the owner had not decided on this call, so it had NOT run: nothing was sent. ` +
        `It is stored and waits for the owner's approval, which may come at any moment. ` +
        `Call id: ${call.id}. ` +
        `Do not call ${exposedName} again for this request: that would create a second request. ` +
        `${checkCallLine(call.id)} If you have other work, do it first and call ${CHECK_CALL} later.`,
    )
  }
  // approved, running, needs_confirmation: it may already be on its way.
  return textResult(
    `This call was approved and is in progress. Its outcome is not known yet; it may already have been sent. ` +
      `Call id: ${call.id}. ` +
      `Do not call ${exposedName} again for this request: that could do it twice. ${checkCallLine(call.id)}`,
  )
}

/** The text blocks of a tool server's error result, shortened. Used only for `unknown`. */
function errorText(result: ToolResult | null): string | null {
  if (result === null || !Array.isArray(result.content)) return null
  const texts = result.content
    .filter((block): block is { type: 'text'; text: string } => {
      const value = block as { type?: unknown; text?: unknown }
      return value.type === 'text' && typeof value.text === 'string'
    })
    .map((block) => block.text)
  if (texts.length === 0) return null
  const text = texts.join('\n')
  return text.length > 2000 ? `${text.slice(0, 2000)}…` : text
}

/** A tool server's result, passed on as MCP defines it: only content and an object structuredContent. */
function passOn(result: ToolResult): ToolResult {
  const answer: ToolResult = { content: Array.isArray(result.content) ? result.content : [] }
  const structured = result.structuredContent
  if (typeof structured === 'object' && structured !== null && !Array.isArray(structured)) answer.structuredContent = structured
  if (result.isError === true) answer.isError = true
  return answer
}

/**
 * The answer for a call, by its status. `historyKey` opens a kept result.
 * `exposedName` is the tool's name as the agent knows it, for the receipt.
 */
export function answerFor(call: Call, historyKey: Buffer, exposedName: string): ToolResult {
  return aboutCall(call, answerByStatus(call, historyKey, exposedName))
}

function answerByStatus(call: Call, historyKey: Buffer, exposedName: string): ToolResult {
  switch (call.status) {
    case 'succeeded': {
      const result = openCallResult(historyKey, call)
      if (result === null) {
        return textResult(`The call ${call.id} succeeded. Its result is no longer kept, so it cannot be shown.`)
      }
      return passOn(result)
    }
    case 'denied':
      if (call.decidedBy === 'rule') {
        return errorResult(
          'A rule set by the owner refuses this call, so it did not run. Do not retry it. If you need it, ask the user.',
        )
      }
      return errorResult(
        `The owner denied this call. It did not run. ` +
          `${call.denyReason !== null && call.denyReason !== '' ? `The owner's reason: "${call.denyReason}".` : 'The owner gave no reason.'} ` +
          'Do not retry this call. Ask the user how to continue.',
      )
    case 'expired':
      return errorResult(
        'This call expired before it completed: it was not approved, run or confirmed in time. The tool server did not perform its action. ' +
          'If it is still needed, ask the user before you call the tool again.',
      )
    case 'failed':
      return errorResult(
        `This call failed: the tool server did not perform its action. The reason: ${call.error ?? 'not recorded'}. You may call the tool again if it is still needed.`,
      )
    case 'unknown': {
      const text = errorText(openCallResult(historyKey, call))
      return errorResult(
        `This call may or may not have been sent: tool-permit cannot tell whether it ran. ` +
          `${text !== null ? `The tool server said: "${text}". ` : ''}` +
          `Do not retry. ${call.tool === REQUEST_TOOL ? 'Ask the user to check at the service whether it happened.' : 'Ask the user to check the Sent folder.'}`,
      )
    }
    case 'pending':
    case 'approved':
    case 'running':
    case 'needs_confirmation':
      return receipt(call, exposedName)
  }
}
