# Architecture

This document describes the design of tool-permit. Some parts are not built yet; the [roadmap](#roadmap) shows the order.

## Purpose

AI agents use tools: MCP servers, REST APIs and command-line tools. tool-permit lets the owner of the agents review each tool call before it runs. The owner approves or denies each call from a phone. tool-permit also keeps a full history: what each agent asked for, what the owner decided, and what the tool returned.

The first use case is email. An agent can read and send email, but each read and each send waits for the owner's approval.

## Components

```
 Agents (Claude Code, Codex, custom bots), each with its own API key
   │  MCP over streamable HTTP
   ▼
 agentgateway (pinned version)
   - connects to the tool servers and holds their credentials
   - authenticates agents by API key
   - per-agent tool lists, logs, traces, rate limits
   │  gRPC "ExtMcp" hook: CheckRequest / CheckResponse
   ▼
 tool-permit (one Rust binary, SQLite)
   - approval queue, rules, history
   - writes the agentgateway config (agents, keys, allow-lists)
   - HTTP API, PWA, Web Push sender
   ▲  HTTPS (Tailscale)            │  Web Push
   │                               ▼
 Owner's phone: installed PWA, signed in with a passkey
```

tool-permit does not implement MCP itself. [agentgateway](https://github.com/agentgateway/agentgateway) does the MCP work and calls tool-permit through its ExtMcp hook. The hook contract has only two gRPC methods, so other gateways can use tool-permit later through small adapters.

| agentgateway | tool-permit |
|---|---|
| MCP protocol, for old and new MCP revisions | Approval queue and decisions |
| Connections to tool servers; tool-name prefixes | Rules: deny, then allow, then ask (the default is ask) |
| Upstream credentials | Agents, keys and allow-lists (tool-permit writes the agentgateway config) |
| Agent authentication (API keys with metadata) | History: requests, decisions, results |
| Per-agent tool lists (CEL rules filter `tools/list`) | PWA, Web Push, passkey login |
| Access logs, OpenTelemetry traces, metrics, rate limits | Expiry of requests that nobody answered |

## Life of a call

1. The agent calls a tool with its API key. agentgateway authenticates the agent and attaches the key's metadata (the agent name).
2. agentgateway calls `CheckRequest`. The call contains the MCP method, the target server, the tool name and the arguments. It also contains metadata from the gateway config: the agent name, the MCP session ID and the request start time.
3. tool-permit checks the agent's allow-list. (The hook runs before the agentgateway allow-list, so tool-permit must check it too.) Then tool-permit applies its rules. If the result is "ask", tool-permit creates a pending request, sends a push notification, and holds the gRPC call open.
4. The owner opens the request in the PWA and makes a decision:
   - **Approve:** tool-permit returns `Pass`, and agentgateway forwards the call.
   - **Deny:** tool-permit returns `PERMISSION_DENIED` with the owner's reason. The agent gets a normal tool error that contains the reason and the instruction "do not retry; ask the user".
   - **No decision in the maximum wait (12 hours by default):** tool-permit denies the call with "not approved in time".
5. The tool runs. agentgateway calls `CheckResponse` with the tool result, and tool-permit stores the result.
6. tool-permit finds the request for each result by the start time of its HTTP request, plus the MCP session ID when the client has one. (Clients that use MCP 2026-07-28 or later have no session.)

Nothing can change between the approval and the tool call: agentgateway forwards the exact request that it held.

A held call does not block other calls. Each pending request has its own gRPC call.

### Stale approvals

A long wait has a risk. The agent can stop before the owner decides, but an approval still runs the action. agentgateway does not tell tool-permit about a cancelled call until the session closes. For this reason, the PWA shows the age of each request and whether its session is still open.

## Timeouts

Each layer must wait at least as long as the tool-permit maximum wait. Then the agent gets the clear "not approved in time" denial, not a timeout error from a lower layer.

| Layer | Setting | Default | Required value |
|---|---|---|---|
| agentgateway hook | `policies.http.requestTimeout` on the processor | 10 s | a little more than the maximum wait |
| agentgateway sessions | `config.mcp.sessionTtl` | 30 min | more than the maximum wait |
| agentgateway hook | `failureMode` | not documented | `failClosed` |
| Claude Code | `MCP_TOOL_TIMEOUT` (milliseconds) | varies | more than the maximum wait |
| Codex | `tool_timeout_sec` in the MCP server config | varies | more than the maximum wait |

agentgateway cannot send MCP progress notifications while it waits for the hook. Some clients cannot wait 12 hours. For these clients, a later version can answer "queued for approval, retry later" and approve the identical retry.

## Data model

The tables, in SQLite:

- `agents`, `api_keys` (hashed), `allow_lists`
- `tool_catalog`: tool names, descriptions and argument schemas from `tools/list` results
- `requests`: status is pending, approved, denied, expired or abandoned
- `decisions`: who decided, when, the reason, and a frozen copy of the rule that decided (if a rule decided)
- `results`
- `rules`: agent, tool, argument condition, effect and expiry
- `push_subscriptions` (one for each device), `passkeys`
- `audit_events` (append-only)

A decision is final. The database clock controls expiry.

## Phone app

The UI is a PWA: a web app that the owner installs on the phone's home screen. It needs no app store and no Firebase account. Web Push works on Android, and on iPhone (iOS 16.4 and later) after the owner adds the app to the Home Screen.

- **HTTPS:** tool-permit uses Tailscale HTTPS, so the approval UI is not on the public internet. The phone must be on the tailnet to open the app. Notifications arrive without Tailscale.
- **Login:** passkeys (Face ID or fingerprint), with a long session on the phone. Passkeys are bound to the hostname. A move to a different hostname means that the owner must register the passkeys again. Until passkeys are built, the owner signs in with a long random token (`TOOL_PERMIT_OWNER_TOKEN`) and gets a session cookie.
- **Web Push:** tool-permit sends each notification with a VAPID key pair and `urgency: high`. Payloads are end-to-end encrypted (RFC 8291). The payload is short ("inbox-triage wants to send an email"); the details load when the owner opens the app.
- **Notifications:** a tap opens `/requests/<id>`. Notifications have no Approve button. An approval from the lock screen is too easy to do by mistake.
- **Live updates:** server-sent events while the app is open.

## Security model

- Upstream credentials exist only behind agentgateway. Each agent has only its own API key.
- There are two separate authentication realms: agent API keys for MCP traffic, and passkeys for approvals. An agent key cannot access the approval API.
- tool-permit fails closed. If the hook is not available, or a timeout occurs, the call is refused.
- Text from the agent is not trusted: its stated reason, email bodies and tool descriptions. The UI shows the real effect of a call (for example the recipients and the body of an email) more clearly than the agent's explanation.

Later versions will add:

- A flag on outbound actions in a session that read untrusted content. Private data, untrusted input and an outbound channel together make prompt-injection leaks possible.
- An alert when an upstream server changes the description or schema of a tool.

## Stack

- **Core service: Rust.** One binary with tokio, tonic (generated from `ext_mcp.proto`), axum, sqlx with SQLite, webauthn-rs and the `web-push` crate. The binary embeds the built PWA and serves it from the same origin.
- **PWA: TypeScript, React and Vite**, built to static files. It uses vite-plugin-pwa (with a custom service worker), TanStack Query, `@simplewebauthn/browser`, Tailwind and shadcn/ui. ts-rs generates the API types from the Rust structs.
- **agentgateway:** a pinned release. An integration test runs against that release, and an upgrade must pass the test.

## Limits

- Until the hook adapter (M2), tool-permit gates only MCP calls through agentgateway. The built-in tools of Claude Code and Codex (shell commands, file edits) do not go through agentgateway.
- There is no change to a call before approval. (The ExtMcp hook can return changed parameters, so a later version can add this.)

## Roadmap

- **M1 (v0.1):** the hook service with a pending queue, approve and deny with a reason, and history with results. Per-agent allow-lists, with the agentgateway config generated from them. Expiry of abandoned requests. The PWA with Web Push and passkey login. A `docker compose` demo and an integration test in CI.
- **M2:** "remember this decision" rules with expiry, an email preview, Gmail tools, and a hook adapter for Claude Code and Codex.
- **M3:** review of tool results before the agent sees them, session context and untrusted-content flags, alerts for changed tool definitions, and more notification channels.
- **M4:** adapters for other gateways, teams with more than one approver, and packages (for example a Helm chart).
