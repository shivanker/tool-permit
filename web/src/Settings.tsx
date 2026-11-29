// Settings: who is signed in, passkeys, notifications on this device, sign-out.

import { useState } from 'react'
import { addPasskey, signOut } from './auth'
import { NotificationsSettings } from './Notifications'
import type { usePush } from './push'
import { navigate } from './router'
import { useSession } from './session'

/** The server allows at most this many passkeys per profile (docs/design.md). */
const MAX_PASSKEYS = 4

export function Settings({ push }: { push: ReturnType<typeof usePush> }) {
  const { me, reloadMe, signedOut } = useSession()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  async function add() {
    setBusy(true)
    setMessage(null)
    const result = await addPasskey()
    setBusy(false)
    if (result.ok) {
      setMessage('The passkey is added.')
      reloadMe()
    } else if (result.cancelled) {
      setMessage('No passkey was added.')
    } else {
      // Better Auth wants a recent sign-in to add a passkey.
      setMessage(`${result.message} If this keeps failing, sign out and sign in again, then add it.`)
    }
  }

  return (
    <>
      <h2 className="sec">
        <span>Settings</span>
      </h2>
      <dl className="details">
        <dt>Signed in as</dt>
        <dd>
          {me.displayName} <span className="note">({me.profile})</span>
        </dd>
        <dt>Passkeys</dt>
        <dd>{me.passkeys}</dd>
      </dl>
      <div className="actions">
        <button className="btn" type="button" disabled={busy || me.passkeys >= MAX_PASSKEYS} onClick={() => void add()}>
          Add a backup passkey
        </button>
      </div>
      {me.passkeys < 2 ? (
        <p className="note">With one passkey, losing that device locks you out. Add a second one.</p>
      ) : null}
      {message ? <p className="note">{message}</p> : null}

      <h2 className="sec">
        <span>Notifications</span>
      </h2>
      <NotificationsSettings push={push} />

      <div className="actions">
        <button
          className="btn quiet"
          type="button"
          onClick={() => {
            void signOut().then(() => {
              navigate('/')
              signedOut()
            })
          }}
        >
          Sign out
        </button>
      </div>
    </>
  )
}
