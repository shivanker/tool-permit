import type { usePush } from './push'

type Push = ReturnType<typeof usePush>

/** A prompt at the top of the pending page, until notifications are on. */
export function NotificationsBanner({ push }: { push: Push }) {
  const { state } = push
  if (state.kind === 'off') {
    return (
      <div className="banner">
        <span>Get a notification on this device when an agent waits for you.</span>
        <button className="btn approve" disabled={push.busy} onClick={() => void push.turnOn()}>
          Turn on notifications
        </button>
        {push.message ? <p className="error">{push.message}</p> : null}
      </div>
    )
  }
  if (state.kind === 'unsupported' && state.hint.includes('Home Screen')) {
    return <div className="banner">{state.hint}</div>
  }
  return null
}

/** The notification settings of this device, in the footer. */
export function NotificationsSettings({ push }: { push: Push }) {
  const { state } = push
  let content
  switch (state.kind) {
    case 'checking':
      content = <span className="note">Checking notifications…</span>
      break
    case 'unsupported':
      content = <span className="note">{state.hint}</span>
      break
    case 'blocked':
      content = (
        <span className="note">
          Notifications are blocked for this site. Allow them in the browser settings.
        </span>
      )
      break
    case 'off':
      content = (
        <>
          <span className="note">Notifications are off for this device.</span>
          <button className="btn quiet" disabled={push.busy} onClick={() => void push.turnOn()}>
            Turn on
          </button>
        </>
      )
      break
    case 'on':
      content = (
        <>
          <span className="note">Notifications are on for this device.</span>
          <button className="btn quiet" disabled={push.busy} onClick={() => void push.test()}>
            Send a test
          </button>
          <button className="btn quiet" disabled={push.busy} onClick={() => void push.turnOff()}>
            Turn off
          </button>
        </>
      )
      break
  }
  return (
    <div className="settings">
      <div className="row">{content}</div>
      {push.message ? <p className="note">{push.message}</p> : null}
    </div>
  )
}
