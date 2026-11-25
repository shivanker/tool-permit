# Architecture

This document describes the design of tool-permit as it is built. Parts that are planned but not built say so; the [roadmap](#roadmap) shows the order.

## Purpose

AI agents use tools: MCP servers, REST APIs and command-line tools. tool-permit lets the owner of the agents review each tool call before it runs. The owner approves or denies each call from a phone. tool-permit also keeps a full history: what each agent asked for, what the owner decided, and what the tool returned.

The first use case is email. An agent can read and send email, but each read and each send waits for the owner's approval.

## Components

```
 Agents (Claude Code, Codex, custom bots), each with its own API key
   │  MCP over streamable HTTP
   ▼
 agentgateway (pinned version)
   - connects to the tool servers
   - authenticates agents by API key
   - rate limits, logs, traces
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
 Owner's phone: installed PWA, signed in with the owner token or a one-time code
```

tool-permit does not implement MCP itself. [agentgateway](https://github.com/agentgateway/agentgateway) does the MCP work and calls tool-permit over gRPC. tool-permit serves two small gRPC services on one port: the gate (Envoy's `ext_authz` protocol, which agentgateway's `extAuthz` policy speaks) and the hook (agentgateway's own `ExtMcp` protocol). The protocol files are vendored unchanged in `crates/tool-permit/proto/agentgateway/`. Both contracts are small, so other gateways can use tool-permit later through small adapters.

| agentgateway | tool-permit |
|---|---|
| MCP protocol, for old and new MCP revisions | The method policy: allow, ask or deny for each kind of message |
| Connections to tool servers; tool-name prefixes | Approval queue and decisions |
| Credentials that the gateway sends to a tool server, if any ([deploy.md](deploy.md#tool-credentials)) | History: requests, decisions, results, the rule that decided |
| Agent authentication (API keys with metadata) | Limits on how many requests one agent can add |
| Removing the headers that name the caller, before any tool server | PWA, Web Push, sign-in |
| Access logs, OpenTelemetry traces, metrics, rate limits | Expiry of requests that nobody answered |

### Why two services

The hook sees only three methods before they run: `tools/call`, `resources/read` and `prompts/get`. agentgateway 1.6.0 has no request phase for anything else: not for `tasks/*`, `completion/complete`, `resources/subscribe`, notifications, or a reply from the agent to a question of the tool server. Each of those can carry data to the tool server. agentgateway's `extAuthz` policy, made for Envoy's external authorization, sees every HTTP request after the API key check, with the whole body and the agent's name, and refuses the request if the service is down. So the gate is the front door for every message, and the hook keeps holding the three methods it sees, with their arguments parsed, and records their results.

The gate and the hook split the work like this:

- **The gate** (`gate.rs`) reads each HTTP request strictly. It accepts only the path `/mcp`, with no query: agentgateway also serves an old SSE transport at `/sse`, which finds the session from the URL, where the gate cannot see it. A GET is `:stream`, a DELETE is `:close-session`. A POST must be one JSON-RPC 2.0 object of an exact shape (request, notification, or reply), with no repeated key at any depth and no key that JSON-RPC does not have; anything else is refused before any rule applies, so agentgateway and the tool server can never read two different messages from the same bytes. The gate works out the message's key (the method name, or one of the `:` keys), looks for extras (a `_meta` key or an HTTP header that is not on its known list), and asks the policy about each. The strictest outcome wins. For the three hook methods the gate leaves the method itself to the hook and checks only the extras. agentgateway removes the agent's API key after its key check; the gate drops any `authorization` header that still arrives before it reads anything else.
- **The hook** (`hook.rs`) reads the three methods with `deny_unknown_fields`, so a field that the owner would not see on the card refuses the call. It applies the policy to the method: `ask` holds the call, `allow` records an approved request and passes, `deny` records a denied request and refuses. After the tool runs, it records the result with the request. It also sees the results of `tasks/*`, to remember the tool server's questions (`questions.rs`) and show them next to the agent's answer.
- **The policy** (`policy.rs`) maps a key to `allow`, `ask` or `deny`. The built-in rules cover every key; [docs/deploy.md](deploy.md#the-method-policy) lists them. A TOML file on the gateway host changes them, for all agents or for one. The first match wins: the agent's exact key, the agent's prefix, the agent's `*`, then the same three from `[defaults]`, then the built-in rules. The policy file is read once at startup, and a file that cannot be read stops tool-permit. A message that a built-in rule allows is not recorded, because the built-in rules allow only protocol chatter; a message that a rule of the file allows is recorded as approved, with the rule.

A call that the gate holds for an extra and that the hook then holds for its method needs two approvals. That is the price of two services with different views; the card says which it is.

### Limits on new requests

`Queue::admit` caps each agent at about 50 pending requests, and gives each agent a budget of 120 new requests that refills at 2 a second. Over a limit, the gate and the hook refuse the message without recording it. The gateway has its own `localRateLimit` with the same numbers, but it applies it after the gate, so it cannot stop a flood of messages that the gate holds or records. The limits are in the queue because the queue is what a flood fills: each pending request is a notification on the owner's phone, and each recorded request is a row in the history.

The limits count requests, not bytes, and a rule that refuses makes no card, so the queue shortens the record of every request that a rule refuses (`refused.rs`). It keeps the first 4 KiB of the `params`, `result` or `error`, and the size of the whole. It keeps the start of a long JSON-RPC `id` and of the first unknown headers and `_meta` entries, and counts the others. It leaves out a session ID or a tool server's question over 1 KiB. A tool call, resource read or prompt request with params over 4 KiB is recorded as the start of its params, as text. So is one whose arguments have very many small values: as a parsed value they would take far more memory than their text. The record of a request that waits for the owner, or that a rule allows, is complete.

### The gateway config check

The gate and the hook rely on each other: the gate lets through the calls that the hook holds, and the hook sees nothing else. Both rely on the gateway config, which a deployment keeps as its own copy and the owner edits by hand. So tool-permit reads that file (`--gateway-config`, set in the compose stack) before each message, and compares its `mcp.policies` with the ones of the config that it was built with (`src/gateway_config.rs`). While they differ, the gate and the hook refuse everything without recording it, and the app shows what differs. They also refuse for 5 seconds after every change of the file, because the gateway loads a changed file a moment after tool-permit can read it. `tool-permit check-config` runs the same check from the command line. [docs/trust.md](trust.md#limits-chosen-not-to-fix) says what the check cannot see.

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

Nothing can change between the approval and the tool call: agentgateway forwards the message that it held. It forwards its own serialization of the message, not the agent's bytes, so it can drop fields that it does not model, add an empty `_meta`, and round a number beyond 64 bits. The hook's card shows a call as agentgateway parsed it, so it matches what runs, and the hook refuses a call with a field that it does not know. A card from the gate shows the agent's raw text, which can differ from what the tool server gets in those ways.

A held call does not block other calls. Each pending request has its own gRPC call.

### Stale approvals

A long wait has a risk. The agent can stop before the owner decides, but an approval still runs the action. When the agent drops the HTTP connection, agentgateway cancels the held gRPC call and the request becomes abandoned, but an agent that keeps the connection open and no longer wants the result looks the same as one that waits. For this reason, the PWA shows the age of each request and its MCP session ID. It does not know whether the session is still open.

## Timeouts

Each layer must wait at least as long as the tool-permit maximum wait. Then the agent gets the clear "not approved in time" denial, not a timeout error from a lower layer.

| Layer | Setting | Default | Required value |
|---|---|---|---|
| agentgateway gate | `policies.http.requestTimeout` under `extAuthz` | 2 s | a little more than the maximum wait |
| agentgateway hook | `policies.http.requestTimeout` on the processor | 10 s | a little more than the maximum wait |
| agentgateway sessions | `config.mcp.sessionTtl` | 30 min | more than the maximum wait |
| agentgateway gate | `failureMode` under `extAuthz` | `deny` | `deny`, set in the config anyway |
| agentgateway hook | `failureMode` on the processor | `failClosed` | `failClosed`, set in the config anyway |
| Claude Code | `MCP_TOOL_TIMEOUT` (milliseconds) | varies | more than the maximum wait |
| Codex | `tool_timeout_sec` in the MCP server config | varies | more than the maximum wait |
| Antigravity | `timeoutSeconds` in the MCP server config, and `scripts/stdio-bridge.py` | 60 s for the response headers, which no setting changes | more than the maximum wait |

agentgateway cannot send MCP progress notifications while it waits for the hook, and it sends no response headers either. A client that stops after a fixed time without headers, as Antigravity does, connects through `scripts/stdio-bridge.py`: a local stdio MCP server that passes each message to the gateway and waits for the answer without a limit. When the client cancels a call or stops the script, the script closes the connection of the call, so the request becomes abandoned as with a direct connection.

Some clients cannot wait 12 hours. For these clients, a later version can answer "queued for approval, retry later" and approve the identical retry.

## Data model

The tables, in SQLite (`crates/tool-permit/migrations/`):

- `requests`: one row for each request. The agent, the server, the action as JSON (shortened if a rule refused it), the session, the status (pending, approved, denied, expired or abandoned), the owner's reason, the rule that decided (if a rule did), the tool server's question (if tool-permit saw one), the times, and the tool result.
- `push_subscriptions`: one for each device that gets notifications.

Agents and their keys are in the agentgateway config, and the method policy is in its own file. Planned, not built: a catalog of the tools that the servers report, "remember this decision" rules, and an append-only audit log.

A decision is final. tool-permit times each wait, and a decision also checks the wall clock, so a request older than the maximum wait cannot be approved, even after the host slept.

## Phone app

The UI is a PWA: a web app that the owner installs on the phone's home screen. It needs no app store and no Firebase account. Web Push works on Android, and on iPhone (iOS 16.4 and later) after the owner adds the app to the Home Screen.

- **HTTPS:** tool-permit uses Tailscale HTTPS, so the approval UI is not on the public internet. The phone must be on the tailnet to open the app. Notifications arrive without Tailscale.
- **Sign-in:** the owner signs in with a long random token (`TOOL_PERMIT_OWNER_TOKEN`), or on another device with a one-time code that a signed-in device makes. Either gives a session cookie that lasts a year. Every session comes from the token, so a new token signs out every device. The API checks only a few wrong codes a second, from everyone together. The owner token is long and random, and is not limited. Planned: passkeys (Face ID or fingerprint), with sessions on the server.
- **Web Push:** tool-permit sends each notification with a VAPID key pair and `urgency: high`. Payloads are end-to-end encrypted (RFC 8291). The payload is short ("inbox-triage wants to use send_email on gmail"): it names the agent, the tool or method and the server, never the arguments. The details load when the owner opens the app.
- **Notifications:** a tap opens `/requests/<id>`. Notifications have no Approve button. An approval from the lock screen is too easy to do by mistake.
- **Live updates:** server-sent events while the app is open.

## Security model

- Upstream credentials exist only behind agentgateway. Each agent has only its own API key.
- There are two separate authentication realms: agent API keys for MCP traffic, and the owner token (with the session cookie and the one-time codes that come from it) for approvals. An agent key cannot access the approval API.
- tool-permit fails closed. If the gate or the hook is not available, or a timeout occurs, the message is refused. A message that tool-permit cannot read, or a method it does not know, is refused too.
- Every message from an agent passes the gate, so nothing reaches a tool server without a rule or the owner saying so. [docs/trust.md](trust.md) lists the guarantees, the tests behind them, and the limits.
- Text from the agent is not trusted. The card shows each argument exactly as the tool server gets it, with its JSON type, and shows invisible characters and the common look-alike characters as code points, so that two different values rarely look the same; [docs/trust.md](trust.md#limits-chosen-not-to-fix) lists the look-alikes that are not marked. It shows no explanation from the agent. Planned: a preview of what a call does, such as an email's recipients and body.

Later versions will add:

- A flag on outbound actions in a session that read untrusted content. Private data, untrusted input and an outbound channel together make prompt-injection leaks possible.
- An alert when an upstream server changes the description or schema of a tool.

## Stack

- **Core service: Rust.** One binary with tokio, tonic (generated from `ext_mcp.proto` and `ext_authz.proto`), axum, sqlx with SQLite, and `web-push-native`. A release build embeds the built PWA and serves it from the same origin.
- **PWA: TypeScript, React and Vite**, built to static files, with a hand-written service worker (`web/public/sw.js`) and plain CSS. `web/src/api.ts` mirrors the API types of `crates/tool-permit/src/api.rs` by hand.
- **agentgateway:** a pinned release. The end-to-end tests run against that release, and an upgrade must pass them.

## Limits

- Until the hook adapter (M2), tool-permit gates only MCP calls through agentgateway. The built-in tools of Claude Code and Codex (shell commands, file edits) do not go through agentgateway.
- There is no change to a call before approval. (The ExtMcp hook can return changed parameters, so a later version can add this.)

## Roadmap

- **M1 (v0.1), built:** the gate and the hook, the method policy with per-agent rules, a pending queue, approve and deny with a reason, history with results and the rule that decided, expiry, the PWA with Web Push and sign-in with the token or a one-time code, a `docker compose` stack, and end-to-end tests in CI. Not built from the first plan for M1: passkey login, and per-agent tool lists generated in the agentgateway config.
- **M2:** "remember this decision" rules with expiry, an email preview, Gmail tools, and a hook adapter for Claude Code and Codex.
- **M3:** review of tool results before the agent sees them, session context and untrusted-content flags, alerts for changed tool definitions, and more notification channels.
- **M4:** adapters for other gateways, teams with more than one approver, and packages (for example a Helm chart).
