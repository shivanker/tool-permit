import { useEffect, useState } from 'react'
import { api } from './api'

/** How often the app asks whether the gateway config still passes. */
const CHECK_MS = 15_000

/**
 * What is wrong with the gateway config of this deployment, asked again
 * every few seconds: no request changes when the file does. Empty while the
 * config passes, while tool-permit does not watch it, and while the answer
 * is unknown.
 */
export function useGatewayConfigProblems(): string[] {
  const [problems, setProblems] = useState<string[]>([])
  useEffect(() => {
    let stopped = false
    const check = () => {
      api
        .gatewayConfig()
        .then((status) => {
          if (!stopped) setProblems(status.problems)
        })
        // The app says elsewhere that it cannot reach tool-permit.
        .catch(() => undefined)
    }
    check()
    const timer = window.setInterval(check, CHECK_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [])
  return problems
}
