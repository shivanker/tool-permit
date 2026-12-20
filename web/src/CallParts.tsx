// The parts of a call's card that only display things. Everything here
// renders text as React text nodes, never as HTML: an agent writes the
// arguments, Google writes the confirmation message, and a service writes its
// answer, so each can contain markup that must stay visible as characters.

import type { ReactNode } from 'react'
import type { CallDetail, CallStatus, CallSummary, ConfirmationView } from './api'
import { hasCodePoint, hasNumber, type HttpRequest, indentedJson, type Mail, queryPairs, reveal, revealLine, show } from './format'

const BADGES: Record<CallStatus, [string, string]> = {
  pending: ['waiting', 'b-amber'],
  approved: ['approved, not sent', 'b-amber'],
  running: ['sending', 'b-blue'],
  needs_confirmation: ['Google asks', 'b-amber'],
  succeeded: ['sent', 'b-green'],
  failed: ['not sent', 'b-red'],
  denied: ['denied', 'b-red'],
  expired: ['expired', 'b-grey'],
  unknown: ['may have been sent', 'b-red'],
}

/** The state of a call, or the HTTP status of one that a service answered, so that a 403 does not look like a success. */
export function StatusBadge({ call: { card, status, httpStatus } }: { call: CallSummary }) {
  if (httpStatus !== null) {
    return <span className={`badge ${httpStatus < 300 ? 'b-green' : httpStatus < 400 ? 'b-amber' : 'b-red'}`}>HTTP {httpStatus}</span>
  }
  // A status this app does not know (a newer server) shows as itself.
  const [label, knownColor] = BADGES[status] ?? [String(status), 'b-grey']
  // The answer is no longer kept, so the app cannot say how it went.
  const color = card === 'request' && status === 'succeeded' ? 'b-grey' : knownColor
  return <span className={`badge ${color}`}>{label}</span>
}

/** Explains the ⟦U+…⟧ marks, shown wherever a marked text is on screen. */
export function MarksNote() {
  return (
    <p className="error marks">
      ⟦U+…⟧ marks a character that is invisible or looks like another, such as a Cyrillic letter
      in an address. The text has that character in that place. Check it before you approve.
    </p>
  )
}

/** A value that is not there, styled so that no text an agent writes can look like it. */
function None({ text = 'none' }: { text?: string }) {
  return <span className="none">{text}</span>
}

function Addresses({ list }: { list: string[] }) {
  if (list.length === 0) return <None />
  return (
    <>
      {list.map((address, index) => (
        // The same address can be in the list twice; the position is the key.
        <span key={index} className="addr">
          {reveal(address)}
        </span>
      ))}
    </>
  )
}

function Line({ label, hint, wide, children }: {
  label: string
  hint?: string
  wide?: boolean
  children: ReactNode
}) {
  return (
    <div className={wide ? 'arg wide' : 'arg'}>
      <dt>
        {label}
        {hint ? <small className="hint">{hint}</small> : null}
      </dt>
      <dd>{children}</dd>
    </div>
  )
}

function count(n: number): string {
  return n === 1 ? '1 address' : `${n} addresses`
}

/**
 * The mail card: every field that will be sent, all of it on screen, with no
 * "more" to tap. Each text goes through `reveal`, which marks invisible and
 * look-alike characters.
 */
export function MailCard({ call, mail }: { call: CallDetail; mail: Mail }) {
  const texts = [
    call.agent,
    call.account ?? '',
    call.connection,
    ...mail.to,
    ...mail.cc,
    ...mail.bcc,
    mail.subject,
    mail.body,
  ]
  const marked = texts.some((text) => hasCodePoint(reveal(text)))
  return (
    <>
      <dl className="args mail">
        <Line label="Agent">{reveal(call.agent)}</Line>
        <Line label="From" hint={`connection ${reveal(call.connection)}`}>
          {call.account === null ? <None text="unknown account" /> : reveal(call.account)}
        </Line>
        <Line label="To" hint={count(mail.to.length)}>
          <Addresses list={mail.to} />
        </Line>
        <Line label="Cc" hint={mail.cc.length > 0 ? count(mail.cc.length) : undefined}>
          <Addresses list={mail.cc} />
        </Line>
        <Line label="Bcc" hint={mail.bcc.length > 0 ? count(mail.bcc.length) : undefined}>
          <Addresses list={mail.bcc} />
        </Line>
        <Line label="Subject">{mail.subject === '' ? <None text="empty" /> : reveal(mail.subject)}</Line>
        <Line label="Body" hint="plain text, exactly as it will be sent" wide>
          {mail.body === '' ? <None text="empty" /> : <span className="body">{reveal(mail.body)}</span>}
        </Line>
      </dl>
      {marked ? <MarksNote /> : null}
    </>
  )
}

/**
 * The request card: every part of the request that will be sent, marked as on
 * the mail card. The query and a JSON body are shown in a form that can be
 * read; where that differs from what is sent, the query says so.
 */
export function RequestCard({ call, request }: { call: CallDetail; request: HttpRequest }) {
  const pairs = queryPairs(request.query)
  const headers = Object.entries(request.headers).map(([name, value]) => `${name}: ${value}`)
  const json = indentedJson(request)
  const body = json ?? request.body
  const marked = [
    ...[call.agent, call.connection, call.account ?? '', request.method, request.host, body ?? ''].map(reveal),
    ...[request.path, ...pairs.flatMap(({ sent, read }) => [sent, read]), ...headers].map(revealLine),
  ].some(hasCodePoint)
  return (
    <>
      <dl className="args">
        <Line label="Agent">{reveal(call.agent)}</Line>
        <Line label="Connection">{reveal(call.connection)}</Line>
        <Line label="Account">{call.account === null ? <None text="no label" /> : reveal(call.account)}</Line>
        <Line label="Method">
          <b>{reveal(request.method)}</b>
        </Line>
        <Line label="Host">{reveal(request.host)}</Line>
        <Line label="Path" wide>
          {revealLine(request.path)}
        </Line>
        <Line label="Query" wide>
          {pairs.length === 0 ? <None /> : null}
          {pairs.map(({ sent, read }, index) => (
            <span key={index} className="addr">
              {revealLine(read)}
              {read === sent ? null : (
                <small className="hint">
                  <span className="none">sent as</span> {revealLine(sent)}
                </small>
              )}
            </span>
          ))}
        </Line>
        <Line label="Headers" hint="tool-permit adds the key and a few of its own" wide>
          {headers.length === 0 ? <None /> : null}
          {headers.map((header) => (
            <span key={header} className="addr">
              {revealLine(header)}
            </span>
          ))}
        </Line>
        <Line label="Body" hint={json === null ? undefined : 'JSON, indented for reading'} wide>
          {body === null ? <None /> : body === '' ? <None text="empty" /> : <span className="body">{reveal(body)}</span>}
        </Line>
      </dl>
      {marked ? <MarksNote /> : null}
    </>
  )
}

/**
 * Arguments that do not have the shape of the card. Nothing is hidden: they
 * are shown as JSON text, with a warning.
 */
export function RawArguments({ call }: { call: CallDetail }) {
  const text = reveal(show(call.arguments))
  return (
    <>
      <p className="error">
        These arguments do not have the shape this app expects for this card. They are shown as
        they are. Read all of it before you approve.
      </p>
      <dl className="args">
        <Line label="Agent">{reveal(call.agent)}</Line>
        <Line label="Account" hint={`connection ${reveal(call.connection)}`}>
          {call.account === null ? <None text="unknown account" /> : reveal(call.account)}
        </Line>
        <Line label="Tool">{reveal(call.tool)}</Line>
      </dl>
      <pre className="args-raw">{text}</pre>
      {hasNumber(call.arguments) ? (
        <p className="note">
          Numbers are shown as this browser read them. A very large number may be rounded here,
          but not in what is sent.
        </p>
      ) : null}
      {hasCodePoint(text) || [call.agent, call.account ?? '', call.connection, call.tool].some((t) => hasCodePoint(reveal(t))) ? (
        <MarksNote />
      ) : null}
    </>
  )
}

/**
 * Google's own confirmation form, shown on the card after the approval.
 * Google's message is plain text: no Markdown, no HTML, no links. There are
 * exactly two buttons, and the only answer that allows anything is
 * ALLOW_ONCE, which is a constant in api.allowOnce, not a value from the page.
 */
export function ConfirmationForm({
  confirmation,
  busy,
  onAllow,
  onDontAllow,
}: {
  confirmation: ConfirmationView
  busy: boolean
  onAllow: () => void
  onDontAllow: () => void
}) {
  const message = reveal(confirmation.message)
  const question = reveal(confirmation.question)
  const label = reveal(confirmation.allowLabel)
  return (
    <section className="confirm">
      <h3>Google asks you to confirm</h3>
      {confirmation.round > 1 ? (
        <p className="note">Google asked again (form {confirmation.round}). Read it again.</p>
      ) : null}
      <pre className="args-raw google">{message}</pre>
      <p className="question">{question}</p>
      {[message, question, label].some(hasCodePoint) ? <MarksNote /> : null}
      <div className="actions">
        <button className="btn approve" type="button" disabled={busy} onClick={onAllow}>
          {label}
        </button>
        <button className="btn deny" type="button" disabled={busy} onClick={onDontAllow}>
          Don't allow
        </button>
      </div>
    </section>
  )
}

type ToolResult = NonNullable<CallDetail['result']>

function textsOf(result: ToolResult): string[] {
  if (!Array.isArray(result.content)) return []
  return result.content.flatMap((block) => {
    const b = block as { type?: unknown; text?: unknown } | null
    return b?.type === 'text' && typeof b.text === 'string' ? [b.text] : []
  })
}

/** An MCP result: its text blocks as text, and the full JSON on request. */
export function Result({ result }: { result: ToolResult }) {
  const texts = textsOf(result)
  return (
    <>
      {texts.map((text, index) => (
        <pre key={index} className="args-raw">
          {text}
        </pre>
      ))}
      <details className="raw">
        <summary>Raw result</summary>
        <pre className="args-raw">{show(result)}</pre>
      </details>
    </>
  )
}

/** The service's answer to a request: its HTTP status first, then the answer as text, in a box that scrolls. */
function ServiceAnswer({ call }: { call: CallDetail }) {
  const { httpStatus, result } = call
  if (httpStatus === null || result === null) {
    return (
      <section className="outcome">
        <p>
          <b>Sent.</b> The service answered.
        </p>
        {result !== null ? (
          <Result result={result} />
        ) : (
          <p className="note">{call.resultExpired ? 'The answer is no longer kept.' : 'No answer was recorded.'}</p>
        )}
      </section>
    )
  }
  return (
    <section className={`outcome ${httpStatus < 300 ? 'ok' : httpStatus < 400 ? '' : 'bad'}`}>
      <p className="http-status">HTTP {httpStatus}</p>
      <p>
        {httpStatus < 300
          ? 'The request was sent, and the service answered.'
          : httpStatus < 400
            ? 'The request was sent, and the service answered with a redirect. tool-permit does not follow it.'
            : 'The request was sent, and the service answered with an error.'}
      </p>
      <pre className="args-raw answer">{textsOf(result).join('\n')}</pre>
    </section>
  )
}

/** What happened to a call that has ended, in words. */
export function Outcome({ call }: { call: CallDetail }) {
  switch (call.status) {
    case 'succeeded':
      if (call.card === 'request') return <ServiceAnswer call={call} />
      return (
        <section className="outcome ok">
          <p>
            <b>Sent.</b>
          </p>
          {call.result !== null ? (
            <Result result={call.result} />
          ) : (
            <p className="note">
              {call.resultExpired ? 'The result is no longer kept.' : 'No result was recorded.'}
            </p>
          )}
        </section>
      )
    case 'denied':
      return (
        <section className="outcome">
          <p>
            <b>Denied</b> {call.decidedBy === 'rule' ? 'by a rule.' : 'by you.'} It was not sent.
          </p>
          {call.denyReason ? <p className="reason">Reason: {reveal(call.denyReason)}</p> : null}
        </section>
      )
    case 'expired':
      return (
        <section className="outcome">
          <p>
            <b>Expired.</b> Nobody approved it in time. It was not sent.
          </p>
        </section>
      )
    case 'failed':
      return (
        <section className="outcome bad">
          <p>
            <b>Not sent</b>
            {call.error ? (
              <>
                {' '}
                (<code>{call.error}</code>)
              </>
            ) : null}
            . tool-permit is sure that it was not sent. The agent may ask again.
          </p>
          {call.result !== null ? <Result result={call.result} /> : null}
        </section>
      )
    case 'unknown':
      if (call.card === 'request') {
        return (
          <section className="outcome warn" role="alert">
            <p>
              <b>This may have been sent.</b> tool-permit sent the request and cannot tell what the service did with it
              {call.error ? (
                <>
                  {' '}
                  (<code>{call.error}</code>)
                </>
              ) : null}
              .
            </p>
            <p>Check at the service whether it happened. tool-permit will not retry it, and the agent is told not to retry.</p>
          </section>
        )
      }
      return (
        <section className="outcome warn" role="alert">
          <p>
            <b>This may have been sent.</b> tool-permit cannot tell whether the tool server
            {call.error ? (
              <>
                {' '}
                (<code>{call.error}</code>)
              </>
            ) : null}{' '}
            sent it.
          </p>
          <p>
            Check the Sent folder of {call.account === null ? 'the account' : reveal(call.account)}.
            tool-permit will not retry it, and the agent is told not to retry.
          </p>
          {call.result !== null ? <Result result={call.result} /> : null}
        </section>
      )
    default:
      return null
  }
}
