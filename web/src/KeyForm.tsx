// The form for the key of a connection. The key is only in this form's state
// until it is saved: it is stored nowhere in the browser, and the server
// never shows it again.

import { useState } from 'react'
import { api, type Connection } from './api'
import { useFailure } from './session'

export function KeyForm({ connection, onSaved, onCancel }: { connection: Connection; onSaved: () => void; onCancel?: () => void }) {
  const failure = useFailure()
  const [token, setToken] = useState('')
  const [accessKeyId, setAccessKeyId] = useState('')
  const [secret, setSecret] = useState('')
  const [account, setAccount] = useState(connection.account ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function save() {
    const label = account.trim() === '' ? {} : { account: account.trim() }
    const key =
      connection.kind === 'aws' ? { accessKeyId: accessKeyId.trim(), secretAccessKey: secret.trim() } : { token: token.trim() }
    setBusy(true)
    setError(null)
    api
      .setKey(connection.id, { ...key, ...label })
      .then(() => {
        setToken('')
        setAccessKeyId('')
        setSecret('')
        onSaved()
      })
      .catch((e: unknown) => setError(failure(e)))
      .finally(() => setBusy(false))
  }

  const keyField = (name: string, label: string, value: string, set: (value: string) => void) => (
    <label>
      {label}
      <input name={name} type="password" value={value} onChange={(event) => set(event.target.value)} autoComplete="off" required />
    </label>
  )
  return (
    <form
      className="stack-form"
      onSubmit={(event) => {
        event.preventDefault()
        save()
      }}
    >
      {connection.kind === 'aws' ? (
        <>
          {keyField('accessKeyId', 'Access key ID', accessKeyId, setAccessKeyId)}
          {keyField('secretAccessKey', 'Secret access key', secret, setSecret)}
        </>
      ) : (
        keyField('token', 'Token', token, setToken)
      )}
      <label>
        Account label (optional)
        <input name="account" value={account} onChange={(event) => setAccount(event.target.value)} maxLength={64} autoComplete="off" />
        <small className="hint">shown on each call, so you can tell whose key it uses</small>
      </label>
      <p className="note">
        The key is not shown again. What it may do is decided where you make it: give it the least that the agent needs.
      </p>
      {error ? <p className="error">{error}</p> : null}
      <div className="actions">
        <button className="btn approve" type="submit" disabled={busy}>
          Store the key
        </button>
        {onCancel ? (
          <button className="btn quiet" type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  )
}
