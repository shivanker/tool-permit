import type { ToolRequest } from './api'
import { ago, dateTime, target } from './format'
import { StatusBadge } from './RequestCard'
import { linkTo } from './router'

export function History({
  requests,
  now,
  empty = 'No requests yet.',
}: {
  requests: ToolRequest[]
  now: number
  empty?: string
}) {
  if (requests.length === 0) {
    return <p className="empty">{empty}</p>
  }
  return (
    <ul className="history">
      {requests.map((request) => (
        <li key={request.id}>
          <div className="row">
            <a className="tool" {...linkTo(`/requests/${request.id}`)}>
              {target(request)}
            </a>
            <StatusBadge status={request.status} />
          </div>
          <div className="row note">
            <span>{request.agent ?? 'unknown agent'}</span>
            <span title={dateTime(request.created)}>{ago(request.created, now)}</span>
          </div>
          {request.rule ? (
            <div className="note">
              Decided by rule <code>{request.rule}</code>
            </div>
          ) : request.reason ? (
            <div className="note">“{request.reason}”</div>
          ) : null}
        </li>
      ))}
    </ul>
  )
}
