// Agents: create one (its key is shown once), choose which connections it
// may use, disable and enable it. Agents are never deleted, so the history
// keeps their names.

import { useCallback, useEffect, useState } from 'react'
import { api, type Agent, type Connection, type CreatedAgent } from './api'
import { reveal } from './format'
import { useFailure, useSession } from './session'

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      className="btn quiet"
      type="button"
      onClick={() => {
        navigator.clipboard
          ?.writeText(text)
          .then(() => setCopied(true))
          .catch(() => setCopied(false))
      }}
    >
      {copied ? 'Copied' : label}
    </button>
  )
}

/**
 * The new agent's key and address. The key lives only in this component's
 * state: it is not stored anywhere, so it is gone when the owner leaves the
 * page or taps "Done". The server never shows it again.
 */
function NewKey({ created, onDone }: { created: CreatedAgent; onDone: () => void }) {
  return (
    <section className="once">
      <h3>Agent {reveal(created.agent.name)} is ready</h3>
      <p className="error">
        Copy the key now. It is not shown again: if you lose it, create another agent.
      </p>
      <dl className="details">
        <dt>Key</dt>
        <dd>
          <code className="secret">{created.key}</code>
        </dd>
        <dt>MCP address</dt>
        <dd>
          <code>{created.mcpUrl}</code>
        </dd>
      </dl>
      <div className="actions">
        <CopyButton text={created.key} label="Copy key" />
        <CopyButton text={created.mcpUrl} label="Copy address" />
        <button className="btn" type="button" onClick={onDone}>
          Done
        </button>
      </div>
      <p className="note">
        The agent sends the key as <code>Authorization: Bearer &lt;key&gt;</code> to the MCP
        address.
      </p>
    </section>
  )
}

function CreateAgent({ onCreated }: { onCreated: (created: CreatedAgent) => void }) {
  const failure = useFailure()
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
          .createAgent(name.trim())
          .then((created) => {
            setName('')
            onCreated(created)
          })
          .catch((e: unknown) => setError(failure(e)))
          .finally(() => setBusy(false))
      }}
    >
      <label htmlFor="agent-name">New agent</label>
      <div className="row">
        <input
          id="agent-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="for example laptop-claude"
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

function AgentRow({
  agent,
  connections,
  onChange,
}: {
  agent: Agent
  connections: Connection[]
  onChange: () => void
}) {
  const failure = useFailure()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function run(request: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    request()
      .catch((e: unknown) => setError(failure(e)))
      .finally(() => {
        setBusy(false)
        onChange()
      })
  }

  function toggleGrant(connectionId: string, on: boolean) {
    const next = on
      ? [...new Set([...agent.grants, connectionId])]
      : agent.grants.filter((id) => id !== connectionId)
    run(() => api.setGrants(agent.id, next))
  }

  return (
    <li>
      <div className="row">
        <b>{reveal(agent.name)}</b>
        {agent.disabled ? <span className="badge b-grey">disabled</span> : <span className="badge b-green">enabled</span>}
      </div>
      {connections.length === 0 ? (
        <p className="note">No connections yet. Add one under Connections.</p>
      ) : (
        <fieldset className="grants" disabled={busy}>
          <legend>May use</legend>
          {connections.map((connection) => (
            <label key={connection.id} className="check">
              <input
                type="checkbox"
                checked={agent.grants.includes(connection.id)}
                onChange={(event) => toggleGrant(connection.id, event.target.checked)}
              />
              {reveal(connection.name)}
              {connection.account ? <span className="note"> ({reveal(connection.account)})</span> : null}
            </label>
          ))}
        </fieldset>
      )}
      <div className="actions">
        {agent.disabled ? (
          <button className="btn quiet" type="button" disabled={busy} onClick={() => run(() => api.enableAgent(agent.id))}>
            Enable
          </button>
        ) : (
          <button className="btn quiet" type="button" disabled={busy} onClick={() => run(() => api.disableAgent(agent.id))}>
            Disable
          </button>
        )}
      </div>
      {error ? <p className="error">{error}</p> : null}
    </li>
  )
}

export function Agents() {
  const { me } = useSession()
  const failure = useFailure()
  const [agents, setAgents] = useState<Agent[] | null>(null)
  const [connections, setConnections] = useState<Connection[]>([])
  const [created, setCreated] = useState<CreatedAgent | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(() => {
    Promise.all([api.agents(), api.connections()])
      .then(([a, c]) => {
        setAgents(a.agents)
        setConnections(c.connections)
        setError(null)
      })
      .catch((e: unknown) => setError(failure(e)))
  }, [failure])

  useEffect(load, [load])

  return (
    <>
      <h2 className="sec">
        <span>Agents</span>
      </h2>
      {created ? <NewKey created={created} onDone={() => setCreated(null)} /> : null}
      <CreateAgent
        onCreated={(next) => {
          setCreated(next)
          load()
        }}
      />
      <p className="note">
        Agents connect to <code>{`${me.mcpOrigin}/mcp/${me.profile}`}</code> with their own key.
      </p>
      {error ? <p className="error">{error}</p> : null}
      {agents === null ? (
        <p className="note">Loading…</p>
      ) : agents.length === 0 ? (
        <p className="empty">No agents yet.</p>
      ) : (
        <ul className="history">
          {agents.map((agent) => (
            <AgentRow key={agent.id} agent={agent} connections={connections} onChange={load} />
          ))}
        </ul>
      )}
    </>
  )
}
