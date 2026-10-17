import { useCallback, useEffect, useState } from 'react'
import { api, ApiError, type ToolRequest } from './api'
import { dateTime, show } from './format'
import { RequestCard } from './RequestCard'

/** One request with its full details. A notification opens this page. */
export function RequestPage({
  id,
  now,
  version,
  onChange,
}: {
  id: number
  now: number
  /** Changes when any request changes, so the page loads again. */
  version: number
  onChange: () => void
}) {
  const [request, setRequest] = useState<ToolRequest | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(() => {
    api
      .request(id)
      .then((loaded) => {
        setRequest(loaded)
        setError(null)
      })
      .catch((e: unknown) => {
        setError(e instanceof ApiError && e.status === 404 ? 'No such request.' : String(e))
      })
  }, [id])

  useEffect(load, [load, version])

  if (error) return <p className="error">{error}</p>
  if (!request) return <p className="note">Loading…</p>
  return (
    <>
      <RequestCard request={request} now={now} onChange={onChange} link={false} />
      <dl className="details">
        <dt>Request</dt>
        <dd>#{request.id}</dd>
        <dt>Asked</dt>
        <dd>{dateTime(request.created)}</dd>
        {request.finished ? (
          <>
            <dt>Decided</dt>
            <dd>{dateTime(request.finished)}</dd>
          </>
        ) : null}
        <dt>Session</dt>
        <dd>{request.session ?? 'none (the client has no MCP session)'}</dd>
      </dl>
      <h2 className="sec">Result</h2>
      {request.result === null ? (
        <p className="note">
          {request.status === 'approved' ? 'No result yet.' : 'The tool did not run.'}
        </p>
      ) : (
        <Result result={request.result} />
      )}
    </>
  )
}

/** An MCP result: its text blocks as text, and the full JSON on request. */
function Result({ result }: { result: unknown }) {
  const content = (result as { content?: unknown } | null)?.content
  const texts = Array.isArray(content)
    ? content.flatMap((block: { type?: string; text?: unknown }) =>
        block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
      )
    : []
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
