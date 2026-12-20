// Connections: an account that tool-permit holds the credentials of, its
// tools and the rule for each tool. Gmail has a sign-in at Google; the other
// kinds have a key that the owner stores.

import { useCallback, useEffect, useState } from 'react'
import { type Agent, api, type Connection, type ConnectionKind, type Rule, type RuleAction } from './api'
import { ACTIONS, dateTime, reveal } from './format'
import { KeyForm } from './KeyForm'
import { ConnectionRules } from './Rules'
import { useFailure } from './session'

const STATUS: Record<Connection['status'], [string, string]> = {
  new: ['not connected', 'b-grey'],
  connected: ['connected', 'b-green'],
  needs_reauth: ['needs sign-in', 'b-red'],
}

const KINDS: Record<ConnectionKind, string> = { gmail: 'Gmail', github: 'GitHub', vercel: 'Vercel', cloudflare: 'Cloudflare', aws: 'AWS' }

/** Starts the sign-in at Google: the server gives the address, the browser goes there. */
function startConnect(id: string): Promise<void> {
  return api.connect(id).then(({ authorizationUrl }) => {
    window.location.assign(authorizationUrl)
  })
}

function ConnectionCard({
  connection,
  rules,
  agents,
  onChange,
}: {
  connection: Connection
  rules: Rule[]
  agents: Agent[]
  onChange: () => void
}) {
  const failure = useFailure()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [replacing, setReplacing] = useState(false)

  function run(request: () => Promise<unknown>, reload = true) {
    setBusy(true)
    setError(null)
    request()
      .then(() => {
        if (reload) onChange()
      })
      .catch((e: unknown) => {
        setError(failure(e))
        onChange()
      })
      .finally(() => setBusy(false))
  }

  const usesKey = connection.auth === 'key'
  const hasKey = usesKey && connection.status === 'connected'
  const [statusLabel, statusColor] = usesKey
    ? hasKey
      ? ['key stored', 'b-green']
      : ['needs a key', 'b-red']
    : (STATUS[connection.status] ?? [connection.status, 'b-grey'])
  return (
    <article className="card">
      <header className="head">
        <b>{reveal(connection.name)}</b>
        <span className="badge b-grey">{KINDS[connection.kind] ?? connection.kind}</span>
        <span className={`badge ${statusColor}`}>{statusLabel}</span>
      </header>
      <dl className="details">
        <dt>Account</dt>
        <dd>{connection.account === null ? <span className="none">none yet</span> : reveal(connection.account)}</dd>
        <dt>Address</dt>
        <dd>
          <code>{connection.url}</code>
        </dd>
      </dl>

      {usesKey && !hasKey ? <KeyForm connection={connection} onSaved={onChange} /> : null}
      {hasKey && replacing ? (
        <>
          <p className="notice">
            Calls that were approved under the old key will fail, and so will the ones that are waiting for you. The agent has to
            ask again.
          </p>
          <KeyForm
            connection={connection}
            onSaved={() => {
              setReplacing(false)
              onChange()
            }}
            onCancel={() => setReplacing(false)}
          />
        </>
      ) : null}

      {!usesKey && connection.status === 'needs_reauth' ? (
        <p className="notice">
          Google no longer accepts this connection's sign-in. Nothing can be sent until you connect
          again, with the same account.
        </p>
      ) : null}
      {!usesKey && connection.status !== 'connected' ? (
        <div className="actions">
          <button className="btn approve" type="button" disabled={busy} onClick={() => run(() => startConnect(connection.id), false)}>
            {connection.status === 'new' ? 'Connect' : 'Connect again'}
          </button>
        </div>
      ) : null}

      {connection.toolChanges.length > 0 ? (
        <section className="notice">
          <p>
            <b>The tool server changed its tools.</b> A call that was waiting when its tool changed
            does not run.
          </p>
          <ul>
            {connection.toolChanges.map((change) => (
              <li key={change.id}>
                {reveal(change.tool)}: {change.kind}, seen {dateTime(change.seenAt)}
              </li>
            ))}
          </ul>
          <button className="btn" type="button" disabled={busy} onClick={() => run(() => api.acknowledgeToolChanges(connection.id))}>
            I have seen this
          </button>
        </section>
      ) : null}

      {connection.tools.length > 0 ? (
        <table className="tools">
          <thead>
            <tr>
              <th>Tool</th>
              <th>For all agents</th>
            </tr>
          </thead>
          <tbody>
            {connection.tools.map((tool) => (
              <tr key={tool.name}>
                <td>
                  <code>{reveal(tool.name)}</code>
                  <small className="hint">agents see {reveal(tool.exposedAs)}</small>
                </td>
                <td>
                  <select
                    aria-label={`Rule for ${tool.name}`}
                    value={tool.action}
                    disabled={busy}
                    onChange={(event) =>
                      run(() =>
                        api.setRule({
                          agentId: null,
                          connectionId: connection.id,
                          tool: tool.name,
                          match: null,
                          action: event.target.value as RuleAction,
                          // The rule may have a note already; setting the action keeps it.
                          note:
                            rules.find(
                              (rule) =>
                                rule.agentId === null &&
                                rule.connectionId === connection.id &&
                                rule.tool === tool.name &&
                                rule.match === null,
                            )?.note ?? null,
                        }),
                      )
                    }
                  >
                    {ACTIONS.map((action) => (
                      <option key={action.value} value={action.value}>
                        {action.label}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="note">No tools yet. They appear after {usesKey ? 'the key is stored' : 'the sign-in'}.</p>
      )}

      {usesKey ? <ConnectionRules connection={connection} rules={rules} agents={agents} onChange={onChange} /> : null}

      <div className="actions">
        {hasKey && !replacing ? (
          <button className="btn quiet" type="button" disabled={busy} onClick={() => setReplacing(true)}>
            Replace the key…
          </button>
        ) : null}
        {connection.status !== 'new' ? (
          <button className="btn quiet" type="button" disabled={busy} onClick={() => run(() => api.refreshTools(connection.id))}>
            Check tools now
          </button>
        ) : null}
        {deleting ? (
          <>
            <span className="note">Delete {reveal(connection.name)} and its stored {usesKey ? 'key' : 'sign-in'}?</span>
            <button className="btn deny" type="button" disabled={busy} onClick={() => run(() => api.deleteConnection(connection.id))}>
              Delete
            </button>
            <button className="btn quiet" type="button" disabled={busy} onClick={() => setDeleting(false)}>
              Cancel
            </button>
          </>
        ) : (
          <button className="btn quiet" type="button" disabled={busy} onClick={() => setDeleting(true)}>
            Delete…
          </button>
        )}
      </div>
      {error ? <p className="error">{error}</p> : null}
    </article>
  )
}

function CreateConnection({ onCreated }: { onCreated: () => void }) {
  const failure = useFailure()
  const [kind, setKind] = useState<ConnectionKind>('gmail')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <form
      className="inline-form"
      onSubmit={(event) => {
        event.preventDefault()
        setBusy(true)
        setError(null)
        api
          .createConnection(kind, name.trim())
          .then(() => {
            setName('')
            onCreated()
          })
          .catch((e: unknown) => setError(failure(e)))
          .finally(() => setBusy(false))
      }}
    >
      <label htmlFor="connection-name">New connection</label>
      <div className="row">
        <select aria-label="Kind" value={kind} onChange={(event) => setKind(event.target.value as ConnectionKind)}>
          {Object.entries(KINDS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <input
          id="connection-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="name"
          autoComplete="off"
          required
        />
        <button className="btn approve" type="submit" disabled={busy || name.trim() === ''}>
          Create
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}
    </form>
  )
}

export function Connections() {
  const failure = useFailure()
  const [connections, setConnections] = useState<Connection[] | null>(null)
  const [rules, setRules] = useState<Rule[]>([])
  const [agents, setAgents] = useState<Agent[]>([])
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(() => {
    Promise.all([api.connections(), api.rules(), api.agents()])
      .then(([c, r, a]) => {
        setConnections(c.connections)
        setRules(r.rules)
        setAgents(a.agents)
        setError(null)
      })
      .catch((e: unknown) => setError(failure(e)))
  }, [failure])

  useEffect(load, [load])

  return (
    <>
      <h2 className="sec">
        <span>Connections</span>
      </h2>
      <CreateConnection onCreated={load} />
      {error ? <p className="error">{error}</p> : null}
      {connections === null ? (
        <p className="note">Loading…</p>
      ) : connections.length === 0 ? (
        <p className="empty">No connections yet.</p>
      ) : (
        connections.map((connection) => (
          <ConnectionCard key={connection.id} connection={connection} rules={rules} agents={agents} onChange={load} />
        ))
      )}
    </>
  )
}
