# AGENTS.md

Instructions for coding agents (Claude Code, Codex) that work in this repo.

tool-permit v2 is a TypeScript server that holds the owner's credentials, shows tools to agents over MCP, and holds chosen calls until the owner approves them on a phone. The plan is in `docs/plan-v2.md` and the design in `docs/design.md`. Read the design before you change the server. The previous version, a Rust service behind agentgateway, is at the tag `rust-v1`.

## Repo layout

- `src/`: the server (TypeScript on Node 24, Hono).
  - `index.ts`: the entry for Vercel. `node.ts`: the entry for Docker (migrations at start, the daily job, the client's address). `cli.ts`: `migrate`, `setup-link`, `prune`.
  - `create-app.ts`: builds the app. The only file that wires the three modules together. It also holds the host-name check.
  - `static.ts`: serves the built web app (`public/`) from memory, on the app host name. `headers.ts`: the security headers, on every answer.
  - `config.ts`: the configuration. The only file that reads `process.env`.
  - `db.ts`, `migrate.ts`: the Postgres pool, a transaction helper, and the migration runner.
  - `core/`: code that the three modules share. It holds no vault key.
  - `submit/`: the agents' MCP endpoint, `/mcp/<profile>`.
  - `decide/`: the owner's API (`/api/*`), login and setup links.
  - `execute/`: the vault, the sign-in at Google, the calls to tool servers, and the requests to the APIs whose keys it holds. The only module that reads the vault key.
- `migrations/`: plain SQL, numbered. `0001_init.sql` has the tables.
- `test/`: tests that need Postgres, HTTP or the fake Google; `test/helpers/`; `test/fake-google/`, a fake of Google's OAuth and Gmail MCP servers; `test/fake-api/`, a fake of the services behind API connections.
- `web/`: the approval app (React, TypeScript, Vite). It has its own `package.json`. It is built into `public/` (`npm run build:web`), which the server serves.
- `deploy/`: the Dockerfile, `compose.yaml` (the app and Postgres), `compose.test.yaml` (adds the fake Google, for `scripts/e2e.sh`), `.env.example`, and `healthcheck.js`.
- `vercel.json`, `.vercelignore`: the Vercel project. `.dockerignore`: what the image build may see.
- `scripts/`: `test-db.sh` starts the Postgres that the tests use. `e2e.sh` builds the image and tests the Compose stack. `deploy-vercel.sh` deploys to the linked Vercel project.
- `docs/plan-v2.md`: the agreed plan. `docs/design.md`: the design. `docs/deploy.md`: the guide for setting up a deployment (Vercel and Neon, Docker, Google, agents). `docs/keys.md`: the guide to scoping the API keys that an owner stores. Keep the design current when a change affects a table, a state, a route, a guarantee or the configuration.

## Setup

You need:

- Node.js 24, with npm.
- Docker, for the tests' Postgres (`scripts/test-db.sh`) and for the Compose stack.

```sh
npm ci --ignore-scripts
(cd web && npm ci --ignore-scripts)
scripts/test-db.sh            # starts Postgres for the tests on 127.0.0.1:54329
```

The server has no build step. Node 24 runs TypeScript files directly by removing the type annotations, so an import names the real file, with `.ts`. Only syntax that can be removed this way is allowed: no `enum`, no parameter properties, no namespaces. `tsc` only checks types.

## Commands

Run these before each commit. CI runs the same commands.

```sh
npm run lint
npm run typecheck
npm test                      # needs the tests' Postgres
(cd web && npm run lint && npm test && npm run build)
```

When you change the Dockerfile, the Compose files, `src/node.ts` or what the server serves, also run `scripts/e2e.sh` (needs Docker; CI runs it too). It builds images named `tool-permit:local` and `tool-permit-fake-google:local` and removes its containers at the end.

Other commands:

```sh
npm run build:web             # build web/ into public/, which the server then serves
npm start                     # node src/node.ts, with the configuration in the environment
scripts/deploy-vercel.sh --prod   # deploy to the linked Vercel project (see docs/deploy.md)
```

## Security scope

tool-permit defends against these:

- An agent, even a prompt-injected one with a valid key, getting a tool server or an API to do anything the rules and the owner did not allow. (What an allowed request then does at the service, such as creating a credential there, is limited by the stored key's scope, not by tool-permit: see `docs/keys.md`.)
- Credentials (tokens of the owner's accounts, the vault key, session cookies, agent keys of other agents) reaching an agent or a third party.
- An approval being used for something other than what the owner saw, or twice.

It trusts the host (Vercel and Neon, or the Docker machine), Google's servers with the Google token only, each API's own servers (GitHub, Vercel, Cloudflare, AWS) with that API's key only, the owner's phone and passkey, the pinned npm packages, and the other people in the same deployment. Profiles are kept apart, but that is separation, not a guarantee: people who do not trust each other use separate deployments.

## Rules

- **Fail closed.** If the server cannot read a request or cannot decide, it refuses. An error never becomes permission. When it is not certain that a call did not run, the call is `unknown`, not `failed`.
- **Keep the module boundary.** `submit` and `decide` never import from `execute` or from each other. Only `src/execute/vault.ts` touches the `secrets` table. Only `src/config.ts` reads `process.env`. Every change of a call's status is in `src/core/calls.ts`. `test/boundaries.test.ts` checks this.
- **Every query filters by profile.** A row of another profile answers like a row that does not exist.
- **Use the database clock.** Compare times with `clock_timestamp()` in SQL, never with the server's clock and never with `now()`.
- **Write no protocol, OAuth, session or cryptographic-primitive code.** Use the libraries that `docs/design.md` lists. Our code is glue.
- **Never log or print a secret,** and never log arguments or results. A log line has an event name and short fields such as ids, names and sizes.
- **Pin dependencies.** Exact versions in `package.json`, `npm ci --ignore-scripts`, no package with an install script. Take a new release after it has been out for a week, unless it fixes a security problem. `better-auth` and `@better-auth/passkey` move together. Tell the owner about any new dependency.
- **Write tests with each component,** and a test for each guarantee in `docs/design.md`. Unit tests go next to the code (`src/**/*.test.ts`); tests that need Postgres or HTTP go in `test/`. Tests use a real Postgres, never a mock of it.
- **CI publishes no image.** The `rust-v1` deployment pulls `ghcr.io/shivanker/tool-permit:main` and `:latest`; nothing may push to those tags.
- Make small commits, each with one change.
- **Agents do not release.** The owner's deployment is built by Vercel from the `release` branch, in a Vercel account that agents have no access to, and a ruleset lets only the owner update `release` (`docs/deploy.md`, step 5b). Push to `main` only. To release, open a pull request from `main` into `release` and leave the merge to the owner. Do not ask for access to that account or its database, and do not store a key that reaches them (`docs/keys.md`). `scripts/deploy-vercel.sh` is for a test project of your own.
