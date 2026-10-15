# AGENTS.md

Instructions for coding agents (Claude Code, Codex) that work in this repo.

## Explaining concepts to the user

Always use ASD-STE100 Simplified Technical English when you explain concepts to the user.

The main ASD-STE100 rules:

- Use approved words, with their approved meanings. Technical names (for example `tokio`, gRPC, passkey) and technical verbs are permitted.
- Use one word for one meaning. Do not use synonyms for variety.
- Keep sentences short: 20 words maximum for instructions, 25 words maximum for descriptions.
- Write one topic in each paragraph, with 6 sentences maximum.
- Use the active voice.
- Use only simple tenses: present, past and future. Do not use "-ing" forms as verbs.
- Write instructions as commands.
- Do not omit articles ("the", "a") or "this".
- Do not use noun clusters of more than 3 words.
- Use vertical lists for complex information.

## Repo layout

- `crates/tool-permit/`: the Rust core (one binary).
  - `src/queue.rs`: the approval queue (pending requests, decisions, results).
  - `src/hook.rs`: the agentgateway ExtMcp hook (gRPC).
  - `proto/agentgateway/`: an unchanged copy of the agentgateway hook protocol.
  - `tests/agentgateway.rs`: end-to-end tests against the pinned agentgateway.
- `web/`: the PWA (React, TypeScript, Vite).
- `docs/architecture.md`: the design.
- `scripts/`: development scripts.

## Commands

Run these commands before each commit. CI runs the same commands.

```sh
cargo fmt --all --check
cargo clippy --all-targets --locked -- -D warnings
scripts/fetch-agentgateway.sh               # one time: download the pinned agentgateway
cargo test --locked -- --include-ignored    # unit tests and end-to-end tests
(cd web && npm ci && npm run lint && npm run build)
```

`cargo test` without `--include-ignored` skips the end-to-end tests, because they need the agentgateway binary.

## Rules

- Write tests with each component. Put unit tests next to the code. Put tests that need agentgateway in `crates/tool-permit/tests/`.
- Fail closed. If tool-permit cannot read a call or cannot decide, it must deny the call.
- Keep the agentgateway version pinned. To upgrade it, follow the steps at the top of `scripts/fetch-agentgateway.sh`, then run the end-to-end tests.
- Make small commits, each with one change.
