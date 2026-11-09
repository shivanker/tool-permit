import { useState } from 'react'
import { api, type Argument, type Status, type ToolRequest } from './api'
import { ago, dateTime, shownArgument, target } from './format'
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

/** The arguments as the agent wrote them. Shown as plain text, never as HTML. */
function Arguments({ request }: { request: ToolRequest }) {
  const action = request.action
  if (action.kind === 'read_resource') {
    return (
      <dl className="args">
        <dt>uri</dt>
        <dd>{action.uri}</dd>
      </dl>
    )
  }
  if (action.kind === 'message') {
    return (
      <dl className="args">
        <div className="arg">
          <dt>message</dt>
          <dd>{action.method}</dd>
        </div>
        {action.params !== null ? (
          <div className="arg">
            <dt>params</dt>
            <dd>{action.params}</dd>
          </div>
        ) : null}
        {action.extras.map((extra) => (
          <div key={`${extra.place}:${extra.name}`} className="arg">
            <dt>
              {extra.place === 'header' ? 'unknown header' : 'unknown _meta'} {extra.name}
            </dt>
            <dd>{extra.value}</dd>
          </div>
        ))}
      </dl>
    )
  }
  return <ArgumentList arguments={action.arguments} />
}

function ArgumentList({ arguments: args }: { arguments: Argument[] }) {
  if (args.length === 0) return <p className="note">No arguments.</p>
  return (
    <dl className="args">
      {args.map((argument) => {
        const { label, text, tag } = shownArgument(argument)
        return (
          <div key={argument.key} className="arg">
            <dt>{label}</dt>
            <dd>
              {text}
              {tag ? <span className="kind">{tag}</span> : null}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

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
