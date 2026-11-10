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
   │  gRPC, one port, two services:
   │  - ext_authz "gate": every HTTP request, before it runs
   │  - ExtMcp "hook": tools/call, resources/read, prompts/get
   │    before they run, and their results after
   ▼
 tool-permit (one Rust binary, SQLite)
   - method policy, approval queue, history
   - HTTP API, PWA, Web Push sender
   ▲  HTTPS (Tailscale)            │  Web Push
   │                               ▼
 Owner's phone: installed PWA, signed in with a passkey
```

tool-permit does not implement MCP itself. [agentgateway](https://github.com/agentgateway/agentgateway) does the MCP work and calls tool-permit over gRPC. tool-permit serves two small gRPC services on one port: the gate (Envoy's `ext_authz` protocol, which agentgateway's `extAuthz` policy speaks) and the hook (agentgateway's own `ExtMcp` protocol). The protocol files are vendored unchanged in `crates/tool-permit/proto/agentgateway/`. Both contracts are small, so other gateways can use tool-permit later through small adapters.

| agentgateway | tool-permit |
|---|---|
| MCP protocol, for old and new MCP revisions | The method policy: allow, ask or deny for each kind of message |
| Connections to tool servers; tool-name prefixes | Approval queue and decisions |
| Upstream credentials | History: requests, decisions, results, the rule that decided |
| Agent authentication (API keys with metadata) | Limits on how many requests one agent can add |
| Per-agent tool lists (CEL rules filter `tools/list`) | PWA, Web Push, passkey login |
| Access logs, OpenTelemetry traces, metrics, rate limits | Expiry of requests that nobody answered |

### Why two services

The hook sees only three methods before they run: `tools/call`, `resources/read` and `prompts/get`. agentgateway 1.6.0 has no request phase for anything else: not for `tasks/*`, `completion/complete`, `resources/subscribe`, notifications, or a reply from the agent to a question of the tool server. Each of those can carry data to the tool server. agentgateway's `extAuthz` policy, made for Envoy's external authorization, sees every HTTP request after the API key check, with the whole body and the agent's name, and refuses the request if the service is down. So the gate is the front door for every message, and the hook keeps holding the three methods it sees, with their arguments parsed, and records their results.

The gate and the hook split the work like this:

- **The gate** (`gate.rs`) reads each HTTP request strictly. It accepts only the path `/mcp`, with no query: agentgateway also serves an old SSE transport at `/sse`, which finds the session from the URL, where the gate cannot see it. A GET is `:stream`, a DELETE is `:close-session`. A POST must be one JSON-RPC 2.0 object of an exact shape (request, notification, or reply), with no repeated key at any depth and no key that JSON-RPC does not have; anything else is refused before any rule applies, so agentgateway and the tool server can never read two different messages from the same bytes. The gate works out the message's key (the method name, or one of the `:` keys), looks for extras (a `_meta` key or an HTTP header that is not on its known list), and asks the policy about each. The strictest outcome wins. For the three hook methods the gate leaves the method itself to the hook and checks only the extras. The agent's API key arrives in the `authorization` header; the gate drops that header before it reads anything else.
- **The hook** (`hook.rs`) reads the three methods with `deny_unknown_fields`, so a field that the owner would not see on the card refuses the call. It applies the policy to the method: `ask` holds the call, `allow` records an approved request and passes, `deny` records a denied request and refuses. After the tool runs, it records the result with the request. It also sees the results of `tasks/*`, to remember the tool server's questions (`questions.rs`) and show them next to the agent's answer.
- **The policy** (`policy.rs`) maps a key to `allow`, `ask` or `deny`. The built-in rules cover every key; [docs/deploy.md](deploy.md#the-method-policy) lists them. A TOML file on the gateway host changes them, for all agents or for one. The first match wins: the agent's exact key, the agent's prefix, the agent's `*`, then the same three from `[defaults]`, then the built-in rules. The policy file is read once at startup, and a file that cannot be read stops tool-permit.

A call that the gate holds for an extra and that the hook then holds for its method needs two approvals. That is the price of two services with different views; the card says which it is.

### Limits on new requests

`Queue::admit` caps each agent at about 50 pending requests, and gives each agent a budget of 120 new requests that refills at 2 a second. Over a limit, the gate and the hook refuse the message without recording it. The gateway has its own `localRateLimit` with the same numbers, but it applies it after the gate, so it cannot stop a flood of messages that the gate holds or records. The limits are in the queue because the queue is what a flood fills: each pending request is a notification on the owner's phone, and each recorded request is a row in the history.

## Life of a call

1. The agent calls a tool with its API key. agentgateway authenticates the agent and attaches the key's metadata (the agent name).
2. agentgateway sends the HTTP request to the gate (`Authorization/Check`), with the body and the agent name. The gate reads the message, and asks the policy about its extras: for a `tools/call` the method itself is the hook's. With no extras the gate answers OK at once. With an unknown header or `_meta` key it holds the request until the owner decides, and refuses it with HTTP 403 and a JSON-RPC error if the owner denies.
3. agentgateway calls `CheckRequest` on the hook. The call contains the MCP method, the target server, the tool name and the arguments. It also contains metadata from the gateway config: the agent name, the MCP session ID and the request start time. The hook applies the policy to the method. If the result is "ask", tool-permit creates a pending request, sends a push notification, and holds the gRPC call open.
4. The owner opens the request in the PWA and makes a decision:
   - **Approve:** tool-permit returns `Pass`, and agentgateway forwards the call.
   - **Deny:** tool-permit returns `PERMISSION_DENIED` with the owner's reason. The agent gets a normal tool error that contains the reason and the instruction "do not retry; ask the user".
   - **No decision in the maximum wait (12 hours by default):** tool-permit denies the call with "not approved in time".
5. The tool runs. agentgateway calls `CheckResponse` with the tool result, and tool-permit stores the result.
6. tool-permit finds the request for each result by the start time of its HTTP request, plus the MCP session ID when the client has one. (Clients that use MCP 2026-07-28 or later have no session.)

Nothing can change between the approval and the tool call: agentgateway forwards the exact request that it held.

A held call does not block other calls. Each pending request has its own gRPC call.

### Stale approvals

A long wait has a risk. The agent can stop before the owner decides, but an approval still runs the action. When the agent drops the HTTP connection, agentgateway cancels the held gRPC call and the request becomes abandoned, but an agent that keeps the connection open and no longer wants the result looks the same as one that waits. For this reason, the PWA shows the age of each request and its MCP session ID. It does not know whether the session is still open.

## Timeouts

Each layer must wait at least as long as the tool-permit maximum wait. Then the agent gets the clear "not approved in time" denial, not a timeout error from a lower layer.

| Layer | Setting | Default | Required value |
|---|---|---|---|
| agentgateway gate | `policies.http.requestTimeout` under `extAuthz` | 10 s | a little more than the maximum wait |
| agentgateway hook | `policies.http.requestTimeout` on the processor | 10 s | a little more than the maximum wait |
| agentgateway sessions | `config.mcp.sessionTtl` | 30 min | more than the maximum wait |
| agentgateway gate | `failureMode` under `extAuthz` | not documented | `deny` |
| agentgateway hook | `failureMode` on the processor | not documented | `failClosed` |
| Claude Code | `MCP_TOOL_TIMEOUT` (milliseconds) | varies | more than the maximum wait |
| Codex | `tool_timeout_sec` in the MCP server config | varies | more than the maximum wait |

agentgateway cannot send MCP progress notifications while it waits for the hook. Some clients cannot wait 12 hours. For these clients, a later version can answer "queued for approval, retry later" and approve the identical retry.

## Data model

The tables, in SQLite:

- `agents`, `api_keys` (hashed), `allow_lists`
- `tool_catalog`: tool names, descriptions and argument schemas from `tools/list` results
- `requests`: status is pending, approved, denied, expired or abandoned, and the policy rule that decided, if a rule did
- `decisions`: who decided, when, the reason, and a frozen copy of the rule that decided (if a rule decided)
- `results`
- `rules`: agent, tool, argument condition, effect and expiry
- `push_subscriptions` (one for each device), `passkeys`
- `audit_events` (append-only)

A decision is final. tool-permit times each wait, and a decision also checks the wall clock, so a request older than the maximum wait cannot be approved, even after the host slept.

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
- tool-permit fails closed. If the gate or the hook is not available, or a timeout occurs, the message is refused. A message that tool-permit cannot read, or a method it does not know, is refused too.
- Every message from an agent passes the gate, so nothing reaches a tool server without a rule or the owner saying so. [docs/trust.md](trust.md) lists the guarantees, the tests behind them, and the limits.
- Text from the agent is not trusted: its stated reason, email bodies and tool descriptions. The UI shows the real effect of a call (for example the recipients and the body of an email) more clearly than the agent's explanation.

Later versions will add:

- A flag on outbound actions in a session that read untrusted content. Private data, untrusted input and an outbound channel together make prompt-injection leaks possible.
- An alert when an upstream server changes the description or schema of a tool.

## Stack

- **Core service: Rust.** One binary with tokio, tonic (generated from `ext_mcp.proto` and `ext_authz.proto`), axum, sqlx with SQLite, webauthn-rs and the `web-push` crate. The binary embeds the built PWA and serves it from the same origin.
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
