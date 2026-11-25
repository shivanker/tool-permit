// Tests of the notice about the gateway config, rendered by React in jsdom.
// Run with `npm test`.
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, test, vi } from 'vitest'
import { GatewayConfigBanner } from '../src/GatewayConfig.tsx'
import { useGatewayConfigProblems } from '../src/gatewayConfig.ts'

// Tells React that the tests wrap their updates in `act`.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const unmounts: (() => void)[] = []

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function render(element: ReactElement): HTMLElement {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => root.render(element))
  unmounts.push(() => act(() => root.unmount()))
  return container
}

test('a config that passes shows nothing', () => {
  const page = render(<GatewayConfigBanner problems={[]} />)
  expect(page.innerHTML).toBe('')
})

test('a config that fails says that everything is refused, and each problem', () => {
  const problems = [
    '`mcp.policies.mcpGuardrails` is missing',
    '`mcp.policies.extAuthz.failureMode` differs from the shipped config, which has "deny"',
  ]
  const page = render(<GatewayConfigBanner problems={problems} />)
  const notice = page.querySelector('[role=alert]')
  expect(notice?.textContent).toContain('tool-permit refuses every message.')
  const shown = [...page.querySelectorAll('li')].map((item) => item.textContent)
  expect(shown).toEqual(problems)
})

function Problems() {
  return <GatewayConfigBanner problems={useGatewayConfigProblems()} />
}

test('the app asks again, so the notice follows the file', async () => {
  vi.useFakeTimers()
  let problems: string[] = []
  const fetched = vi.fn(async (path: string) => {
    expect(path).toBe('/api/gateway-config')
    return new Response(JSON.stringify({ checked: true, problems }))
  })
  vi.stubGlobal('fetch', fetched)

  const page = render(<Problems />)
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(page.querySelector('[role=alert]')).toBeNull()

  // The owner breaks the file, then repairs it.
  problems = ['`mcp.policies.mcpGuardrails` is missing']
  await act(() => vi.advanceTimersByTimeAsync(15_000))
  expect(page.querySelector('li')?.textContent).toBe(problems[0])
  problems = []
  await act(() => vi.advanceTimersByTimeAsync(15_000))
  expect(page.querySelector('[role=alert]')).toBeNull()
  expect(fetched).toHaveBeenCalledTimes(3)
})
