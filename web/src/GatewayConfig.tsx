/**
 * Tells the owner that tool-permit refuses every message, and why. Shows
 * nothing while the gateway config passes its check.
 */
export function GatewayConfigBanner({ problems }: { problems: string[] }) {
  if (problems.length === 0) return null
  return (
    <div className="blocked" role="alert">
      <p>
        <strong>tool-permit refuses every message.</strong> The agentgateway config of this
        deployment fails its check, so the gateway may not send every message here.
      </p>
      <ul>
        {problems.map((problem) => (
          <li key={problem}>{problem}</li>
        ))}
      </ul>
      <p>
        On the gateway host, compare <code>agentgateway/config.yaml</code> with the one that
        ships with tool-permit. This notice goes away when the file passes.
      </p>
    </div>
  )
}
