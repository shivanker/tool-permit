# AGENTS.md

Instructions for coding agents (Claude Code, Codex) that work in this repo.

## Repo layout

- `crates/tool-permit/`: the Rust core (one binary).
  - `src/queue.rs`: the approval queue (pending requests, decisions, results).
  - `src/refused.rs`: what the history keeps of a message that a rule refused (a short record).
  - `src/hook.rs`: the agentgateway ExtMcp hook (gRPC).
  - `src/gate.rs`: the gate, an ext_authz service (gRPC, same port as the hook) that reads every message and applies the policy.
  - `src/api.rs`, `src/auth.rs`: the HTTP API of the approval app, and the owner token.
  - `src/web.rs`: serves the web app from `web/dist` (embedded in release builds).
  - `proto/agentgateway/`: unchanged copies of the agentgateway hook protocol (`ext_mcp.proto`) and Envoy's external authorization protocol (`ext_authz.proto`, `shared_envoy.proto`).
  - `src/gateway_config.rs`: the check of a deployment's agentgateway config against the shipped one. The gate and the hook refuse everything while it fails; `tool-permit check-config` runs it by hand.
  - `src/policy.rs`: the method policy (which MCP messages are allowed, held or denied) and its TOML file.
  - `src/questions.rs`: a bounded memory of the tool server's questions (`inputRequests`), to show next to the agent's answer.
  - `tests/api.rs`: integration tests of the HTTP API.
  - `tests/policy_file.rs`: tests that a bad or missing policy file stops the binary at startup.
  - `tests/deploy_script.rs`: tests of `scripts/new-deployment.sh` (file modes, key hashes, agent names).
  - `tests/agentgateway.rs`: end-to-end tests against the pinned agentgateway.
  - `tests/gateway_config.rs`: tests that the shipped gateway config sends every request to the gate and the hook, and that the test config (`tests/fixtures/agentgateway.yaml`) passes the same check as a deployment.
- `crates/demo-mail/`: an MCP server with a fake mailbox, for demos and tests.
- `crates/e2e/`: end-to-end tests of the docker compose stack (run with `scripts/e2e.sh`).
- `web/`: the approval app (React, TypeScript, Vite).
- `deploy/`: the docker compose stack, its agentgateway config, and `policy.toml`, the method policy that a new deployment starts with (no rules, so the built-in rules apply).
- `Dockerfile`: one image with `tool-permit` and `demo-mail`.
- `docs/architecture.md`: the design.
- `docs/deploy.md`: how to deploy on a new machine. Keep it current when a change affects setup.
- `docs/trust.md`: what tool-permit guarantees, the test behind each guarantee, and the limits left as they are. Keep it current when a guarantee, a known list or a limit changes.
- `scripts/`: development and deployment scripts (`new-deployment.sh` creates a deployment on the gateway host; `connect-agent.sh` connects an agent on the agent machine; `stdio-bridge.py` connects an agent whose HTTP client stops waiting before the owner decides, and `tests/agentgateway.rs` tests it).

## Setup

To build and test, you need:

- Rust, the stable toolchain with clippy and rustfmt (`rustup component add clippy rustfmt`). CI uses the latest stable; the Dockerfile uses 1.98. No system protoc is needed.
- Node.js 24, with npm.
- Docker, with Docker Compose 2.17 or later, for `scripts/e2e.sh`.
- curl (for `scripts/fetch-agentgateway.sh`) and python3 (for `scripts/e2e.sh` and for the tests of `scripts/stdio-bridge.py`).

To deploy, follow `docs/deploy.md`.

## Commands

Run these commands before each commit. CI runs the same commands.

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
scripts/fetch-agentgateway.sh               # one time: download the pinned agentgateway
cargo test --locked -- --include-ignored    # unit, integration and agentgateway tests
(cd web && npm ci && npm run lint && npm test && npm run build)
scripts/e2e.sh                              # needs Docker: builds the image, tests the compose stack
```

`cargo test` without `--include-ignored` skips the agentgateway tests, because they need the agentgateway binary. Plain `cargo test` never runs `crates/e2e`; `scripts/e2e.sh` runs it.

## Security scope

tool-permit defends against these:

- An agent, even a prompt-injected one with a valid key, getting a tool server to do anything the owner did not approve.
- Credentials (the owner token, the session cookie, tool credentials) leaking to agents or to third parties.

A compromised or malicious tool server is out of scope. It holds its own credentials and can use them directly, so no gate helps. Do not add isolation between tool servers as a security fix. Still treat it as a bug if tool-permit or the gateway hands a tool server a secret that is not its own.

## Rules

- Write tests with each component. Put unit tests next to the code. Put tests that need agentgateway in `crates/tool-permit/tests/`.
- Fail closed. If tool-permit cannot read a call or cannot decide, it must deny the call.
- Keep the agentgateway version pinned, in `scripts/fetch-agentgateway.sh` and in `deploy/compose.yaml`. To upgrade it, follow the steps at the top of `scripts/fetch-agentgateway.sh`, then run the end-to-end tests.
- Make small commits, each with one change.
