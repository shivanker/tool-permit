// The rules of a connection that uses a key: the ones that shipped with it and
// the owner's, with a form to change one or to add one.

import { useState } from 'react'
import { type Agent, api, type Connection, MATCH_FIELDS, type Match, type Rule, type RuleAction, type RuleChangeBody } from './api'
import { ACTIONS, reveal } from './format'
import { useFailure } from './session'

const ACTION_COLORS: Record<RuleAction, string> = { ask: 'b-amber', allow: 'b-green', deny: 'b-red' }

const FIELD_HINTS: Record<(typeof MATCH_FIELDS)[number], string> = {
  method: 'for example GET|HEAD',
  host: 'for example api\\.github\\.com',
  path: 'without the query, for example /repos/[^/]+/[^/]+/issues',
  query: 'escaped, without the ?',
  headers: 'a line "name: value" and a line feed each, sorted by name',
  body: 'a JSON body without spaces, its keys sorted',
}

/**
 * The form of one rule. `save` sends it; if the server refuses (for example a
 * pattern), the form stays as it is and shows why.
 */
function RuleForm({
  rule,
  agents,
  save,
  onDone,
}: {
  /** The rule to change, or null to add one. */
  rule: Rule | null
  agents: Agent[]
  save: (change: RuleChangeBody, agentId: string | null) => Promise<unknown>
  onDone: () => void
}) {
  const failure = useFailure()
  const [agentId, setAgentId] = useState(rule?.agentId ?? '')
  const [action, setAction] = useState<RuleAction>(rule?.action ?? 'deny')
  const [patterns, setPatterns] = useState<Match>(() =>
    // An empty field here means "no pattern", so a stored pattern that is empty
    // shows as `()`, which matches the same: the empty text only.
    Object.fromEntries(Object.entries(rule?.match ?? {}).map(([field, pattern]) => [field, pattern === '' ? '()' : pattern])),
  )
  const [note, setNote] = useState(rule?.note ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A rule for every request stays one: the server does not let it get patterns.
  const plain = rule !== null && rule.match === null

  function submit() {
    const match = Object.fromEntries(Object.entries(patterns).filter(([, pattern]) => pattern !== ''))
    setBusy(true)
    setError(null)
    save({ action, match: plain ? null : match, note: note.trim() === '' ? null : note.trim() }, agentId === '' ? null : agentId)
      .then(onDone)
      .catch((e: unknown) => {
        setError(failure(e))
        setBusy(false)
      })
  }

  return (
    <form
      className="stack-form"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      {rule === null ? (
        <label>
          Agent
          <select name="agent" value={agentId} onChange={(event) => setAgentId(event.target.value)}>
            <option value="">All agents</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {reveal(agent.name)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label>
        Action
        <select name="action" value={action} onChange={(event) => setAction(event.target.value as RuleAction)}>
          {ACTIONS.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      {plain ? null : (
        <>
          <p className="note">
            A pattern (RE2) must match the whole value: <code>/user/.*</code> matches <code>/user/keys</code>, and{' '}
            <code>/user/</code> does not. A part left empty can be anything; <code>()</code> means that it must be empty.
          </p>
          {MATCH_FIELDS.map((field) => (
            <label key={field}>
              {field}
              <input
                name={field}
                value={patterns[field] ?? ''}
                onChange={(event) => setPatterns({ ...patterns, [field]: event.target.value })}
                maxLength={512}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
              />
              <small className="hint">{FIELD_HINTS[field]}</small>
            </label>
          ))}
        </>
      )}
      <label>
        Note (optional)
        <input name="note" value={note} onChange={(event) => setNote(event.target.value)} maxLength={200} autoComplete="off" />
      </label>
      {error ? <p className="error">{error}</p> : null}
      <div className="actions">
        <button className="btn approve" type="submit" disabled={busy}>
          Save rule
        </button>
        <button className="btn quiet" type="button" disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  )
}

function RuleRow({ rule, agents, onChange }: { rule: Rule; agents: Agent[]; onChange: () => void }) {
  const failure = useFailure()
  const [mode, setMode] = useState<'shown' | 'editing' | 'deleting'>('shown')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function remove() {
    setBusy(true)
    setError(null)
    api
      .deleteRule(rule.id)
      .then(onChange)
      .catch((e: unknown) => setError(failure(e)))
      .finally(() => setBusy(false))
  }

  const agent = agents.find((item) => item.id === rule.agentId)
  return (
    <li>
      <div className="row">
        <b>{rule.agentId === null ? 'All agents' : reveal(agent?.name ?? rule.agentId)}</b>
        <span className={`badge ${ACTION_COLORS[rule.action]}`}>{ACTIONS.find((item) => item.value === rule.action)?.label}</span>
      </div>
      {rule.note ? <div className="note">{reveal(rule.note)}</div> : null}
      {mode === 'editing' ? (
        <RuleForm
          rule={rule}
          agents={agents}
          save={(change) => api.changeRule(rule.id, change).then(onChange)}
          onDone={() => setMode('shown')}
        />
      ) : (
        <>
          {rule.match === null ? (
            <p className="note">Every request that no rule with patterns matches.</p>
          ) : (
            <dl className="details patterns">
              {MATCH_FIELDS.filter((field) => rule.match?.[field] !== undefined).map((field) => (
                <div key={field}>
                  <dt>{field}</dt>
                  <dd>{rule.match?.[field] === '' ? <span className="none">empty</span> : reveal(rule.match?.[field] ?? '')}</dd>
                </div>
              ))}
            </dl>
          )}
          <div className="actions">
            {mode === 'deleting' ? (
              <>
                <span className="note">Delete this rule?</span>
                <button className="btn deny" type="button" disabled={busy} onClick={remove}>
                  Delete rule
                </button>
                <button className="btn quiet" type="button" disabled={busy} onClick={() => setMode('shown')}>
                  Keep
                </button>
              </>
            ) : (
              <>
                <button className="btn quiet" type="button" onClick={() => setMode('editing')}>
                  Edit rule
                </button>
                <button className="btn quiet" type="button" onClick={() => setMode('deleting')}>
                  Delete rule…
                </button>
              </>
            )}
          </div>
        </>
      )}
      {error ? <p className="error">{error}</p> : null}
    </li>
  )
}

/** `rules` are all the profile's; the ones of this connection are shown. */
export function ConnectionRules({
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
  const [adding, setAdding] = useState(false)
  const own = rules.filter((rule) => rule.connectionId === connection.id)
  return (
    <section className="rules">
      <h3>Rules for requests</h3>
      <p className="note">
        Of the rules with patterns that match a request, the strictest counts, before the rule for the whole tool. A tool that is
        denied as a whole stays denied. With no rule, tool-permit asks you.
      </p>
      {own.length > 0 ? (
        <ul className="history">
          {own.map((rule) => (
            <RuleRow key={rule.id} rule={rule} agents={agents} onChange={onChange} />
          ))}
        </ul>
      ) : (
        <p className="note">No rules yet.</p>
      )}
      {adding ? (
        <RuleForm
          rule={null}
          agents={agents}
          save={(change, agentId) => api.setRule({ ...change, agentId, connectionId: connection.id, tool: 'request' }).then(onChange)}
          onDone={() => setAdding(false)}
        />
      ) : (
        <div className="actions">
          <button className="btn" type="button" onClick={() => setAdding(true)}>
            Add a rule
          </button>
        </div>
      )}
    </section>
  )
}
