import { useState } from 'react'
import { api, type Status, type ToolRequest } from './api'
import { ago, dateTime, fieldsOf, hasCodePoint, reveal, target } from './format'
import { linkTo } from './router'

const BADGES: Record<Status, string> = {
  pending: 'b-amber',
  approved: 'b-green',
  denied: 'b-red',
  expired: 'b-grey',
  abandoned: 'b-grey',
}

export function StatusBadge({ status }: { status: Status }) {
  return <span className={`badge ${BADGES[status]}`}>{status}</span>
}

/** One request: who asked, what the call does, and the decision buttons. */
export function RequestCard({
  request,
  now,
  onChange,
  link = true,
}: {
  request: ToolRequest
  now: number
  onChange: () => void
  link?: boolean
}) {
  const pending = request.status === 'pending'
  return (
    <article className={`card ${pending ? 'card-pending' : ''}`}>
      <header className="head">
        <span className="agent">{request.agent ?? 'unknown agent'}</span>
        <span className="arrow">→</span>
        {link ? (
          <a className="tool" {...linkTo(`/requests/${request.id}`)}>
            {target(request)}
          </a>
        ) : (
          <code className="tool">{target(request)}</code>
        )}
        <StatusBadge status={request.status} />
        <span className="timer" title={dateTime(request.created)}>
          asked {ago(request.created, now)}
        </span>
      </header>
      {request.question !== null ? <Question text={request.question} /> : null}
      <Arguments request={request} />
      <Decided request={request} />
      {pending ? <Decision request={request} onChange={onChange} /> : null}
    </article>
  )
}

/**
 * Who decided: a rule of the policy, or the owner (with the reason, if the
 * owner gave one). A rule and the owner must look different, because a rule
 * can approve a call that nobody looked at.
 */
function Decided({ request }: { request: ToolRequest }) {
  if (request.rule) {
    return (
      <p className="reason">
        Decided by rule <code>{request.rule}</code>
      </p>
    )
  }
  return request.reason ? <p className="reason">Your reason: {request.reason}</p> : null
}

/**
 * What the tool server asked, before the agent sent the answer below. The
 * owner decides on the answer, so the owner reads the question too. It is
 * shown only if tool-permit saw it. Plain text, never HTML.
 */
function Question({ text }: { text: string }) {
  return (
    <section className="question">
      <h3>The tool server asked</h3>
      <pre className="args-raw">{reveal(text)}</pre>
    </section>
  )
}

/** What the agent asks for, as the agent wrote it. Shown as plain text, never as HTML. */
function Arguments({ request }: { request: ToolRequest }) {
  const action = request.action
  if (!KNOWN_KINDS.includes(action.kind)) {
    // The server is newer than this app. Do not hide what it sent.
    return (
      <>
        <p className="error">
          This app does not know this kind of request. Check it before you approve.
        </p>
        <pre className="args-raw">{JSON.stringify(action, null, 2)}</pre>
      </>
    )
  }
  const fields = fieldsOf(action)
  const marked =
    hasCodePoint(target(request)) ||
    fields.some((field) => hasCodePoint(field.label) || hasCodePoint(field.text))
  const note = marked ? (
    <p className="error">
      ⟦U+…⟧ marks a character that is invisible or looks like another. Check it before you
      approve.
    </p>
  ) : null
  if (fields.length === 0) {
    return (
      <>
        <p className="note">No arguments.</p>
        {note}
      </>
    )
  }
  return (
    <>
      <dl className="args">
        {fields.map((field, index) => (
          // Two lines can have the same label (two unknown headers with the
          // same name cannot, but a label is not a key), so use the position.
          <div key={index} className="arg">
            <dt>
              {field.label}
              {field.hint ? <small className="hint">{field.hint}</small> : null}
            </dt>
            <dd>
              {field.text}
              {field.tag ? <span className="kind">{field.tag}</span> : null}
            </dd>
          </div>
        ))}
      </dl>
      {note}
    </>
  )
}

const KNOWN_KINDS: string[] = [
  'call_tool',
  'read_resource',
  'get_prompt',
  'message',
  'shortened_call',
]

function Decision({ request, onChange }: { request: ToolRequest; onChange: () => void }) {
  const [denying, setDenying] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function decide(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      onChange()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      onChange() // The request can have changed, for example by expiry.
    } finally {
      setBusy(false)
    }
  }

  if (denying) {
    return (
      <form
        className="deny-form"
        onSubmit={(event) => {
          event.preventDefault()
          void decide(() => api.deny(request.id, reason))
        }}
      >
        <label htmlFor={`reason-${request.id}`}>Tell the agent why (optional)</label>
        <textarea
          id={`reason-${request.id}`}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={2}
          autoFocus
        />
        <div className="actions">
          <button className="btn deny" type="submit" disabled={busy}>
            Deny
          </button>
          <button className="btn" type="button" onClick={() => setDenying(false)} disabled={busy}>
            Cancel
          </button>
        </div>
        {error ? <p className="error">{error}</p> : null}
      </form>
    )
  }
  return (
    <>
      <div className="actions">
        <button
          className="btn approve"
          disabled={busy}
          onClick={() => void decide(() => api.approve(request.id))}
        >
          Approve
        </button>
        <button className="btn deny" disabled={busy} onClick={() => setDenying(true)}>
          Deny…
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}
    </>
  )
}
