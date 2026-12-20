// The queue and the history: one row per call, each opening its card.

import { useCallback, useEffect, useState } from 'react'
import { api, type CallSummary } from './api'
import { StatusBadge } from './CallParts'
import { ago, dateTime, reveal, until } from './format'
import { linkTo } from './router'
import { useFailure } from './session'

export function CallRows({ calls, now }: { calls: CallSummary[]; now: number }) {
  return (
    <ul className="history">
      {calls.map((call) => (
        <li key={call.id}>
          <div className="row">
            <a className="tool" {...linkTo(`/calls/${call.id}`)}>
              {reveal(call.connection)} ·{' '}
              {reveal(call.request === null ? call.tool : `${call.request.method} ${call.request.host}${call.request.path}`)}
            </a>
            <StatusBadge call={call} />
          </div>
          <div className="row note">
            <span>{reveal(call.agent)}</span>
            <span title={dateTime(call.createdAt)}>{ago(call.createdAt, now)}</span>
            {call.finishedAt === null ? (
              <span title={dateTime(call.expiresAt)}>expires {until(call.expiresAt, now)}</span>
            ) : null}
            {call.status === 'pending' && !call.agentWaiting ? <span>no agent waiting</span> : null}
          </div>
          {call.denyReason ? <div className="note">“{reveal(call.denyReason)}”</div> : null}
        </li>
      ))}
    </ul>
  )
}

/** The open calls, which the signed-in shell loads and keeps fresh. */
export function Queue({ calls, loaded, now }: { calls: CallSummary[]; loaded: boolean; now: number }) {
  // Newest first, whatever order the server sends.
  const sorted = [...calls].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  return (
    <>
      <h2 className="sec">
        <span>Waiting for you</span>
        <span>newest first</span>
      </h2>
      {!loaded ? (
        <p className="note">Loading…</p>
      ) : sorted.length === 0 ? (
        <p className="empty">Nothing is waiting. New calls appear here.</p>
      ) : (
        <CallRows calls={sorted} now={now} />
      )}
      <p className="note">Agents write the arguments. Read each call before you approve it.</p>
    </>
  )
}

export function History({ now }: { now: number }) {
  const failure = useFailure()
  const [calls, setCalls] = useState<CallSummary[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(
    async (before: string | null) => {
      try {
        const page = await api.history(before)
        setCalls((old) => (before === null ? page.calls : [...old, ...page.calls]))
        setNext(page.nextBefore)
        setLoaded(true)
        setError(null)
      } catch (e) {
        setError(failure(e))
      } finally {
        setBusy(false)
      }
    },
    [failure],
  )

  useEffect(() => {
    void load(null)
  }, [load])

  return (
    <>
      <h2 className="sec">
        <span>History</span>
        <span>newest first</span>
      </h2>
      {error ? <p className="error">{error}</p> : null}
      {!loaded ? (
        <p className="note">Loading…</p>
      ) : calls.length === 0 ? (
        <p className="empty">No calls yet.</p>
      ) : (
        <CallRows calls={calls} now={now} />
      )}
      {next !== null ? (
        <div className="actions">
          <button className="btn quiet" type="button" disabled={busy} onClick={() => {
              setBusy(true)
              void load(next)
            }}>
            Older calls
          </button>
        </div>
      ) : null}
    </>
  )
}
