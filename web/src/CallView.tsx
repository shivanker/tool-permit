// One call's card, with the owner's decisions. A notification opens this.
//
// Approve sends the binding hash of the card on screen: the server refuses
// the approval (409) if the call is no longer what that card showed, and then
// this page loads the card again and says so. Approve, confirm and deny all
// answer with the updated card, which can now carry Google's form.

import { useCallback, useEffect, useState } from 'react'
import { ApiError, api, type CallDetail, isFinal } from './api'
import { ConfirmationForm, MailCard, Outcome, RawArguments, RequestCard, StatusBadge } from './CallParts'
import { ago, dateTime, parseHttpRequest, parseMail, reveal, until } from './format'
import { useFailure, usePolling } from './session'

const REFRESH_MS = 4_000

export function CallView({ id, now, onChange }: { id: string; now: number; onChange?: () => void }) {
  const failure = useFailure()
  const [call, setCall] = useState<CallDetail | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setCall(await api.call(id))
      setLoadError(null)
    } catch (e) {
      setLoadError(e instanceof ApiError && e.status === 404 ? 'No such call.' : failure(e))
    }
  }, [id, failure])

  // The shell gives each call its own instance (key = id), so there is no
  // card of another call to clear first.
  useEffect(() => {
    void load()
  }, [load])

  // While the call is still moving (for example, sending), keep it fresh.
  // Not while a decision is on its way, so the answer is what the page shows.
  usePolling(() => void load(), REFRESH_MS, call !== null && !isFinal(call.status) && !busy)

  /** Sends one decision, and shows the card that the server answers with. */
  async function decide(request: () => Promise<CallDetail>) {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      setCall(await request())
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // The call changed under the owner: decided elsewhere, expired, or no
        // longer what the screen showed. Show what it is now.
        await load()
        setNotice('This call had changed, so it was loaded again. Check it before you decide.')
      } else {
        setError(failure(e))
      }
    } finally {
      setBusy(false)
      onChange?.()
    }
  }

  if (loadError && !call) return <p className="error">{loadError}</p>
  if (!call) return <p className="note">Loading…</p>

  const mail = call.card === 'mail' ? parseMail(call.arguments) : null
  const request = call.card === 'request' ? parseHttpRequest(call.arguments) : null
  const open = !isFinal(call.status)
  return (
    <article className={`card ${open ? 'card-pending' : ''}`} data-call={call.id}>
      <header className="head">
        <span className="agent">{reveal(call.agent)}</span>
        <span className="arrow">→</span>
        <code className="tool">
          {reveal(call.connection)} · {reveal(call.tool)}
        </code>
        <StatusBadge call={call} />
      </header>
      <p className="times note">
        <span title={dateTime(call.createdAt)}>Asked {ago(call.createdAt, now)}</span>
        {open ? (
          <span title={dateTime(call.expiresAt)}> · expires {until(call.expiresAt, now)}</span>
        ) : call.finishedAt ? (
          <span title={dateTime(call.finishedAt)}> · ended {ago(call.finishedAt, now)}</span>
        ) : null}
      </p>
      {notice ? <p className="notice">{notice}</p> : null}

      {call.arguments === null ? (
        <p className="note">The arguments of this call are no longer kept.</p>
      ) : mail !== null ? (
        <MailCard call={call} mail={mail} />
      ) : request !== null ? (
        <RequestCard call={call} request={request} />
      ) : (
        <RawArguments call={call} />
      )}

      {call.status === 'pending' ? (
        <PendingDecision call={call} busy={busy} decide={decide} />
      ) : call.status === 'approved' ? (
        <SendNow call={call} busy={busy} decide={decide} />
      ) : call.status === 'running' ? (
        <p className="note">Sending… This page updates by itself.</p>
      ) : call.status === 'needs_confirmation' && call.confirmation !== null ? (
        <ConfirmationForm
          confirmation={call.confirmation}
          busy={busy}
          onAllow={() => {
            const confirmationId = call.confirmation!.id
            void decide(() => api.allowOnce(call.id, confirmationId))
          }}
          onDontAllow={() => {
            const confirmationId = call.confirmation!.id
            void decide(() => api.denyConfirmation(call.id, confirmationId))
          }}
        />
      ) : call.status === 'needs_confirmation' ? (
        // The server should always send the form with this status. Without
        // it there is nothing to answer, so offer nothing.
        <p className="error">Google asks for a confirmation, but the form did not arrive. Load the page again.</p>
      ) : (
        <Outcome call={call} />
      )}
      {error ? <p className="error">{error}</p> : null}
    </article>
  )
}

type Decide = (request: () => Promise<CallDetail>) => Promise<void>

function NoAgentWaiting() {
  return (
    <p className="notice">
      No agent is waiting for this call any more. If you send it now, the agent can get the result
      later with check_call.
    </p>
  )
}

function PendingDecision({ call, busy, decide }: { call: CallDetail; busy: boolean; decide: Decide }) {
  const [denying, setDenying] = useState(false)
  const [reason, setReason] = useState('')
  // The hash of the card this component shows, captured with it.
  const { id, bindingHash, agentWaiting } = call

  if (denying) {
    return (
      <form
        className="deny-form"
        onSubmit={(event) => {
          event.preventDefault()
          void decide(() => api.deny(id, reason))
        }}
      >
        <label htmlFor={`reason-${id}`}>Tell the agent why (optional)</label>
        <textarea
          id={`reason-${id}`}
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
      </form>
    )
  }
  return (
    <>
      {agentWaiting ? null : <NoAgentWaiting />}
      <div className="actions">
        <button
          className="btn approve"
          type="button"
          disabled={busy}
          onClick={() => void decide(() => api.approve(id, bindingHash))}
        >
          {agentWaiting ? 'Approve' : 'Send now'}
        </button>
        <button className="btn deny" type="button" disabled={busy} onClick={() => setDenying(true)}>
          Deny…
        </button>
      </div>
    </>
  )
}

/**
 * A call that is approved but did not start, for example because the server
 * stopped between the approval and the send. Sending it again is safe: the
 * server claims a call once.
 */
function SendNow({ call, busy, decide }: { call: CallDetail; busy: boolean; decide: Decide }) {
  const { id, bindingHash, agentWaiting } = call
  return (
    <>
      <p className="notice">
        <b>Approved, not sent.</b> The approval is recorded, but the {call.card === 'mail' ? 'email' : 'request'} has not
        gone out.
      </p>
      {agentWaiting ? null : <NoAgentWaiting />}
      <div className="actions">
        <button
          className="btn approve"
          type="button"
          disabled={busy}
          onClick={() => void decide(() => api.approve(id, bindingHash))}
        >
          Send now
        </button>
      </div>
    </>
  )
}
