# tool-permit v2: design

This turns [plan-v2.md](plan-v2.md) into something to build from. The plan's decisions are settled; this document adds the detail. Where the two disagree, the plan wins and this document has a bug.

Scope: milestones M0 and M1 (one job: an agent asks to send an email from the owner's Gmail, and the owner approves it on a phone).

## Facts the design rests on

Checked on 2026-11-29 against the documentation the plan links to.

- **Google's Workspace MCP servers are stateless and speak MCP revision 2026-07-28 only.** No `initialize`, no session. Every request carries the protocol version, client info and client capabilities in `params._meta`. Gmail is at `https://gmailmcp.googleapis.com/mcp/v1`.
- **`send_message` needs Google's confirmation flow.** The call answers `resultType: "input_required"` with one form (`approval_choice`, with choices such as `ALLOW_ONCE`, `ALLOW_TOOL_ALWAYS`, `DENY_ONCE`) and an opaque `requestState`. The client retries the same call with the same arguments, the `requestState` and the answer. A client that does not declare form elicitation gets error `-32021`. Google binds the challenge to the exact arguments. How long a challenge stays valid is not documented.
- **Google needs a pre-registered OAuth client** (no dynamic registration), with "Use this client for an AI-powered agent" ticked, `access_type=offline` and `prompt=consent`. The narrowest scope that can send is `https://www.googleapis.com/auth/gmail.send`.
- **MCP TypeScript SDK v2** is stable: `@modelcontextprotocol/server` and `client` 2.4.0, `@modelcontextprotocol/hono` 2.0.2. The server side is a per-request factory (`createMcpHandler`) with no session. The SDK does not check tokens, does not limit body size and does not refuse duplicate JSON keys; it drops fields it does not know. We do those checks before the SDK sees a request.
- **Better Auth 1.7.29** with `@better-auth/passkey`: a passkey can be registered without a session when `registration.requireSession` is false. Our `resolveUser` and `afterVerification` callbacks decide who may register, which is where the one-time setup link is checked. Release 1.7.16 fixed the advisory about origin and user verification in passkey checks.
- **Vercel** finds a Hono app at `src/index.ts` (default export) and runs it as one function with Fluid compute: many requests share an instance, the limit is 300 s, and waiting on I/O does not count as CPU time. Files in `public/` are served by the CDN, not by the function. Hobby cron jobs run once a day.
- **Neon** recommends `pg` with a pool and `attachDatabasePool` for Fluid compute. The pooled URL is PgBouncer in transaction mode: transactions with `SELECT ... FOR UPDATE` work; session locks and `LISTEN` do not. The free compute sleeps after 5 minutes idle.
- **Client timeouts:** Claude Code waits 60 s for the first byte of an HTTP tool call; Codex stops a tool call at 60 s by default. A 45 s hold fits both.

## Repo layout

```
package.json            the server package; exact dependency versions
vercel.json             build command, static headers, cron
src/
  index.ts              Vercel entry: export default app
  node.ts               Node entry for Docker: @hono/node-server
  cli.ts                migrate, setup-link, prune
  app.ts                builds the Hono app; the only file that wires the three modules together
  config.ts             the only file that reads process.env
  db.ts                 pg pool and a transaction helper
  migrate.ts            runs migrations/*.sql in order
  core/                 shared code and types; holds no vault key
  submit/               agents: /mcp/<profile>
  decide/               the owner: /api/*, login, push subscriptions
  execute/              the only module that reads the vault key and the Google client secret
migrations/             plain SQL, numbered
test/                   integration tests, helpers, and fake-google/ (a fake Google for tests)
web/                    the approval app (Vite, React); built into public/
deploy/                 Dockerfile and compose.yaml
scripts/                test-db.sh, e2e.sh
docs/
```

Unit tests sit next to the code (`src/**/*.test.ts`). Tests that need Postgres, HTTP or the fake Google are in `test/`.

The server has no build step. Node 24 runs TypeScript files directly by removing the type annotations, so imports name the real file (`import { x } from './calls.ts'`) and `tsc` only checks types. Only syntax that can be removed this way is allowed (`erasableSyntaxOnly`): no `enum`, no parameter properties.

## The three modules and their boundary

| Module | Serves | May read |
|---|---|---|
| `submit` | Agents, at `/mcp/<profile>` on the MCP host name | agent key hashes, grants, rules, calls; the history key |
| `decide` | The owner's browser, at `/api/*` on the app host name | the session, everything of that profile except `secrets`; the history key |
| `execute` | Nobody directly. `submit` and `decide` call it through the `Executor` interface | `secrets`, the vault key, the Google client secret |

Rules, each checked by `test/boundaries.test.ts`:

- `submit` and `decide` import from `core` and from themselves. They never import from `execute` or from each other.
- `execute` imports from `core` and from itself.
- `process.env` appears only in `src/config.ts`. `loadConfig()` returns `{ shared, execute }`. `app.ts` hands `execute` (vault key, Google client id and secret) only to `createExecutor`.
- Only `src/execute/vault.ts` reads or writes the `secrets` table.
- Every `UPDATE` of `calls.status` is in `src/core/calls.ts`.

The interface, in `src/core/types.ts`:

```ts
interface Executor {
  /** Claims an approved call, calls the tool server once, and stores the outcome. Never throws for a tool-server failure. */
  run(profile: string, callId: string): Promise<void>
  startConnect(profile: string, connectionId: string): Promise<{ authorizationUrl: string }>
  finishConnect(profile: string, params: URLSearchParams): Promise<{ connectionId: string }>
  refreshTools(profile: string, connectionId: string): Promise<void>
  disconnect(profile: string, connectionId: string): Promise<void>
}
```

If the vault part moves to its own deployment later, this interface becomes an HTTP call and nothing else changes.

## Two keys

- **Vault key** (`VAULT_KEY`): seals `secrets` (Google tokens). Only `execute` has it.
- **History key** (`HISTORY_KEY`): seals call arguments, results and Google's confirmation forms. All three modules need it: `submit` stores arguments and returns results, `decide` shows both.

Both use AES-256-GCM from `node:crypto` through one helper, `src/core/seal.ts`: `seal(key, plaintext, aad)` and `open(key, sealed, aad)`. The sealed form is one version byte, a random 12-byte nonce, the ciphertext and the 16-byte tag. The associated data names the row and column, so a sealed value moved to another row does not open: `secret:<connection id>:<kind>` for the vault, `call:<call id>:<column>` for history.

## Tables

`migrations/0001_init.sql` is the source of truth. Every table except `profiles` has a `profile` column, and every query filters by it.

| Table | Columns that matter |
|---|---|
| `profiles` | `name` (short, `[a-z][a-z0-9-]*`), `display_name`. Synced from `PROFILES` by `migrate`. |
| `agents` | `id`, `profile`, `name`, `key_hash` (SHA-256 of the key), `disabled`, rate bucket (`tokens`, `tokens_at`). Never deleted, so history keeps its names. |
| `connections` | `id`, `profile`, `name`, `kind` (`gmail`), `url`, `status` (`new`, `connected`, `needs_reauth`), `account` (the Google address), `tools` (cached tool list with a hash per definition), `tools_fetched_at`. |
| `secrets` | `connection_id`, `kind` (`oauth_tokens`), `sealed`. Deleted with the connection. |
| `oauth_flows` | `state_hash`, `profile`, `connection_id`, `sealed` (PKCE verifier and discovery state, vault key), `expires_at` (10 minutes). |
| `grants` | `agent_id`, `connection_id`. |
| `rules` | `agent_id` or null, `connection_id` or null, `tool` or null, `action`. A tool needs a connection. One rule per combination. |
| `calls` | See the state machine. |
| `tool_changes` | `connection_id`, `tool`, `old_hash`, `new_hash`, `seen_at`, `acknowledged_at`. |
| `push_subscriptions` | `profile`, `endpoint`, `p256dh`, `auth`. |
| `setup_tokens` | `token_hash`, `profile`, `expires_at`, `used_at`. |
| Better Auth's own | `user` (with a `profile` field the browser cannot set), `session`, `account`, `verification`, `passkey`, `rateLimit`. Generated by Better Auth's CLI into `migrations/0002_auth.sql`. |

All times are `timestamptz`, and every comparison with the clock uses Postgres `now()`, never the server's clock.

## Rules

`resolve(agent, connection, tool)` in `src/core/rules.ts`:

1. Take the rules that match (a null field matches anything).
2. The rule with the most non-null fields wins.
3. If several are tied, the most restrictive wins: deny, then ask, then allow.
4. No rule: ask.

## The catalogue: which tools exist

M1 allows only what `src/core/catalogue.ts` lists. It is code, not a table.

- Connection kinds: `gmail`, at `https://gmailmcp.googleapis.com/mcp/v1`, OAuth scopes `gmail.send openid email`.
- Tools: `send_message` only, with **our own, narrower input schema**: `to` (1 to 100 addresses), `cc`, `bcc`, `subject` (required, at most 998 characters), `body` (required, plain text, at most 200 KiB). Nothing else. An address is a plain address with no display name. `htmlBody`, `attachments`, `includeSignature`, `draftId`, `replyToMessageId` and `replyThreadId` are not in the schema, so a call that carries one is refused as an unknown field. `reply` and `forward` are not in the catalogue, so they are never listed and never forwarded.

A tool server's tool that is not in the catalogue does not exist for agents. The tool-definition hash covers Google's own definition (name, description, input schema, annotations), as fetched.

## The call state machine

### Columns of `calls`

`id` (uuid), `profile`, `agent_id`, `connection_id`, snapshots for history (`agent_name`, `connection_name`, `connection_url`, `account`), `tool`, `tool_hash`, `args_sealed`, `args_hash`, `args_bytes`, `binding_hash`, `status`, `decision` (`approve`, `deny`), `decided_by` (`owner`, `rule`), `decided_at`, `deny_reason`, `approved_hash`, `created_at`, `expires_at`, `waiting_until`, `run_token`, `lease_until`, `rounds`, `confirmation_sealed`, `result_sealed`, `result_expires_at`, `error`, `finished_at`.

**The binding hash** is SHA-256 over the canonical JSON (RFC 8785) of `{ v: 1, profile, connection_id, connection_url, account, tool, tool_hash, args_hash }`. `args_hash` is SHA-256 over the canonical JSON of the arguments. An approval names the binding hash the owner's screen showed.

### States

| State | Meaning | Ends? |
|---|---|---|
| `pending` | Stored; waiting for the owner. | |
| `approved` | The owner or an allow rule approved it. It has not started. | |
| `running` | One runner holds it, with a lease. | |
| `needs_confirmation` | Google answered with its form. Waiting for the owner's answer. | |
| `succeeded` | The tool server returned a result. | yes |
| `failed` | It certainly did not run, or the tool server said it failed. `error` says why. | yes |
| `denied` | The owner or a deny rule refused it. | yes |
| `expired` | Nobody approved, ran or confirmed it before `expires_at`. | yes |
| `unknown` | It may have run. Nobody can tell. Never retried. | yes |

### Transitions

Each is one `UPDATE ... WHERE id = $1 AND profile = $2 AND status = <from> AND <guard>`. If it changes no row, the transition did not happen and the caller treats that as a refusal.

| From | To | Who | Guard and effect |
|---|---|---|---|
| (new) | `pending` | submit, rule is ask | Limits hold (below). `expires_at = now() + lifetime`. |
| (new) | `approved` | submit, rule is allow | `decided_by = rule`. Submit then calls `Executor.run`. |
| (new) | `denied` | submit, rule is deny | `decided_by = rule`. No arguments are stored. |
| `pending` | `approved` | decide | `expires_at > now()` and `binding_hash = <hash from the screen>`. Sets `approved_hash`. Decide then calls `Executor.run`. |
| `pending`, `needs_confirmation` | `denied` | decide | Stores the reason. Google is not called. |
| `approved` | `running` | execute (the claim) | `expires_at > now()` and every recheck below, in the same transaction. Sets a fresh `run_token` and `lease_until = now() + 120 s`. |
| `approved` | `failed` | execute | A recheck failed. `error = recheck:<which>`. |
| `running` | `succeeded`, `failed`, `unknown` | execute | `run_token` matches. Stores the sealed result or the error. Clears the lease. |
| `running` | `needs_confirmation` | execute | `run_token` matches and `rounds < 3`. Stores the sealed form and `requestState`; `rounds + 1`. At 3 rounds it goes to `failed`. |
| `needs_confirmation` | `approved` | decide | `expires_at > now()`. The answer is `ALLOW_ONCE`. Decide then calls `Executor.run`, which retries with the stored `requestState`. |
| `pending`, `approved`, `needs_confirmation` | `expired` | anyone (sweep) | `expires_at <= now()`. |
| `running` | `unknown` | anyone (sweep) | `lease_until <= now()`. |

`sweep(profile)` runs the last two rows. It runs before every read of calls (the agent's poll, `check_call`, the owner's lists) and in the daily job. Nothing depends on it for safety: every guard above checks the time itself, so a late approval fails even if no sweep ran.

### The rechecks at the claim

The claim transaction locks the call row (`FOR UPDATE`) and checks, against current data:

1. `status = approved` and `expires_at > now()`.
2. The agent exists, is enabled and belongs to the call's profile.
3. A grant from that agent to that connection exists.
4. The rule for (agent, connection, tool) resolves to something other than deny. For a call that a rule approved, it still resolves to allow.
5. The connection exists, is `connected`, and its `url` and `account` equal the snapshots on the call.
6. The tool is in the catalogue, and the connection's cached hash for it equals `tool_hash`. Before the transaction, `execute` refreshes the cached tool list if it is more than an hour old; a changed definition is recorded in `tool_changes`.
7. The arguments open with the history key, pass the catalogue schema again, and hash to `args_hash`. The binding hash computed from current data equals `binding_hash`, and for an owner's approval also `approved_hash`.

Any failure moves the call to `failed` and nothing is sent.

### What counts as failed, and what as unknown

After the claim, `execute` makes exactly one `tools/call` request. It never retries one, except once after a `401`, which means Google did not accept the request at all.

- **`succeeded`:** a result with `resultType: complete` and no `isError`.
- **`needs_confirmation`:** `resultType: input_required` with exactly the form we understand (see below). Any other `input_required` is `failed`: Google asked for something and did nothing.
- **`failed`:** a result with `isError: true`; a JSON-RPC error with HTTP 4xx; no usable token (refresh failed, so the connection becomes `needs_reauth`); an error before the request was written (DNS, connection refused, TLS).
- **`unknown`:** everything else. A timeout (30 s), a connection that broke after the request was written, HTTP 5xx, a response we cannot parse, an exception we did not expect, or an expired lease.

The list of `failed` cases is an allow-list. When in doubt, the outcome is `unknown`.

### Google's confirmation form

- `execute` declares form elicitation and handles `input_required` itself; the SDK's automatic answering is off.
- It accepts a form only if it has one input request, of method `elicitation/create`, mode `form`, with one required string property whose `enum` contains `ALLOW_ONCE`. Otherwise the call is `failed`.
- The owner's screen shows Google's `message` as plain text (no Markdown rendering, no links) and two buttons: Google's label for `ALLOW_ONCE`, and "Don't allow".
- The API accepts only `ALLOW_ONCE` or a refusal. The server never sends any other choice, so "always allow" cannot be chosen by any path. Nothing answers the form without the owner.
- "Don't allow" moves the call to `denied` without calling Google; the challenge lapses.
- The retry sends the same arguments, the stored `requestState` unchanged, and `inputResponses`. If Google answers with a new form, that is a new round.

### Limits

Enforced in Postgres, in the transaction that inserts the call, with the agent's row locked:

- At most 5 open calls per agent (`pending`, `approved`, `running`, `needs_confirmation`).
- At most 512 KiB of arguments in an agent's open calls.
- A request budget per agent: 60 requests, refilled at 1 a second. Every MCP request takes one.
- A request body is at most 256 KiB.

A call over a limit is refused with an error result and creates no row.

### Pruning

`prune()` (the daily job, and `cli.ts prune`): sweeps; clears `result_sealed` after `result_expires_at` (24 hours after it finished); clears `args_sealed` and `confirmation_sealed` 30 days after a call finished; deletes expired `oauth_flows` and `setup_tokens`. The decision record (who, what tool, when, the hashes, the outcome) stays.

## The MCP endpoint: `/mcp/<profile>`

Built on `createMcpHandler` from `@modelcontextprotocol/server` with a low-level server made per request, serving 2026-07-28 and, statelessly, the older revisions that Claude Code and Codex may still speak. Responses are JSON, not streams.

A request passes these steps in order. A failure at any step ends the request.

1. **Host.** The request's host is the MCP host name. On that host name every path except `/mcp/<profile>` is 404. On the app host name `/mcp/*` is 404.
2. **Method and headers.** Only `POST`. A request with a `Cookie` or an `Origin` header is refused (403): no browser may drive this endpoint.
3. **Key.** `Authorization: Bearer tpk_<43 characters>`. The server looks up the SHA-256 of the key. The agent must exist, be enabled, and its profile must equal the profile in the path. Every failure gives the same 401, before the body is read.
4. **Budget.** One request from the agent's budget, or 429.
5. **Body.** At most 256 KiB. Parsed with `lossless-json`, which refuses duplicate keys at any depth; numbers that a double cannot hold exactly are refused. The envelope is checked with a strict Zod schema: one object (no batch), `jsonrpc`, `id` (string or integer), `method`, `params`, and nothing else. For `tools/call`, `params` may hold only `name`, `arguments` and `_meta`. `_meta` may hold anything: it is never forwarded.
6. **Method list.** `tools/list`, `tools/call`, and what the protocol itself needs: `server/discover`, `initialize`, `notifications/initialized`, `ping`, `notifications/cancelled`. Anything else gets `-32601`.
7. **The SDK** gets the body we parsed (`parsedBody`), not the bytes, so it cannot read the request differently from us.

Only `name` and the validated `arguments` ever reach a tool server. Headers, `_meta` and everything else an agent sends stop here.

**`tools/list`** returns, in a fixed order:

- For each connection that is granted to the agent and `connected`: each catalogue tool whose rule is not deny, named `<connection name>__<tool>`, with our input schema, a description that says the call waits for the owner and may return a receipt, and no output schema.
- `check_call`, with input `{ id: string }`.

**`tools/call` for a tool:**

1. Find the connection and tool from the name; it must be granted, connected and in the catalogue. Validate the arguments with the catalogue's strict schema. Resolve the rule.
2. Deny: record a `denied` row without arguments, return an error result.
3. Allow: insert as `approved`, call `Executor.run`, return the outcome.
4. Ask: insert as `pending` (with limits), send a push to the profile's devices, then hold.
5. **The hold:** until 45 s after the request arrived, read the call's status with backoff (250 ms, growing by half, at most 2 s). Stop when the status is final, or when the client goes away. Set `waiting_until` so the owner's card knows whether an agent is waiting.
6. Answer by status:

| Status | Result for the agent |
|---|---|
| `succeeded` | Google's `content` (and `structuredContent`). |
| `denied` | Error result: the owner denied it, with the reason. "Do not retry this call. Ask the user how to continue." |
| `expired` | Error result: nobody approved it in time; it did not run. |
| `failed` | Error result: it did not complete, with the error text. |
| `unknown` | Error result: it may have been sent. "Do not retry. Ask the user to check the Sent folder." |
| not final | The receipt. |

**The receipt** is a normal (non-error) result whose text says: the call was submitted; it has **not** run yet; do not call the tool again for the same request, because that would create a second one; call `check_call` with this id to get the outcome.

**`check_call`** finds the call by id, agent and profile together. Another agent's id, another profile's id and a made-up id all give the same "no such call" error. It holds like a tool call (up to 45 s) and answers with the same table.

Errors inside the server give an error result that does not claim the call did not run, unless the server knows that.

## The owner's API: `/api/*`

JSON only. Served on the app host name. Every route except `/api/health`, `/api/auth/*` and `/api/cron/daily` needs a session; the profile comes from the session and every query filters by it. Requests that change something need `Content-Type: application/json` and an `Origin` equal to the app origin (Hono's `csrf` middleware). An id that belongs to another profile answers 404, the same as an id that does not exist.

| Route | Does |
|---|---|
| `GET /api/health` | `{ ok: true }`. No database. |
| `GET /api/me` | Profile, display name, passkey count, VAPID public key. 401 when signed out. |
| `GET /api/calls?view=open\|history&before=<cursor>` | Cards without bodies. `open` is `pending`, `approved`, `running`, `needs_confirmation`. |
| `GET /api/calls/:id` | The full card: agent, connection, account, tool, arguments, binding hash, status, times, whether an agent is waiting, Google's form if any, the result if kept. |
| `POST /api/calls/:id/approve` `{ bindingHash }` | `pending` to `approved`, then `Executor.run`. For a call already `approved` it only runs it. Answers with the card after the run, which may now show Google's form. |
| `POST /api/calls/:id/deny` `{ reason? }` | To `denied`. |
| `POST /api/calls/:id/confirm` `{ choice: "ALLOW_ONCE" }` | `needs_confirmation` to `approved`, then `Executor.run`. |
| `GET /api/agents`, `POST /api/agents` `{ name }` | List; create. Creating answers with the key once. It is never shown again. |
| `POST /api/agents/:id/disable`, `/enable` | |
| `PUT /api/agents/:id/grants` `{ connectionIds }` | Replaces the agent's grants. |
| `GET /api/connections`, `POST /api/connections` `{ kind, name }` | List (with tools, tool changes and status); create as `new`. |
| `POST /api/connections/:id/connect` | `{ authorizationUrl }`: the browser goes there. |
| `POST /api/oauth/finish` `{ query }` | Finishes the sign-in with the query string Google sent back. |
| `POST /api/connections/:id/refresh-tools`, `DELETE /api/connections/:id` | Delete also deletes its secrets. |
| `GET /api/rules`, `PUT /api/rules`, `DELETE /api/rules/:id` | |
| `POST /api/push/subscriptions`, `DELETE /api/push/subscriptions`, `POST /api/push/test` | |
| `GET /api/cron/daily` | `prune()`. Needs `Authorization: Bearer <CRON_SECRET>`. |

`/oauth/callback` is a page of the web app, not an API route. Google sends the browser there; the page posts the query string to `/api/oauth/finish`. This is needed because the session cookie is `SameSite=Strict` and so is not sent on the navigation that comes from Google.

**Approving, in the app.** The card shows the agent, the sending account, To, Cc, Bcc, subject, body and the age of the request, with look-alike and invisible characters marked as in `rust-v1` (`web/src/format.ts`). If `waiting_until` has passed, the card says that no agent is waiting and the button reads "Send now". Approve runs the call in the same request, so the answer shows the result or Google's form on the same screen.

**Push.** `web-push` with VAPID keys. A push goes only to the subscriptions of the call's profile. Its text names the agent, the connection and the tool. It never contains arguments.

## Owner login

Better Auth with `@better-auth/passkey` and nothing else.

- **Users** are created only by `migrate`, one per profile, from `PROFILES`. `databaseHooks.user.create.before` returns false, so no request can create one.
- **Passkeys:** `rpID` and `origin` come from `APP_ORIGIN` and are fixed in the config. `userVerification: required`, `residentKey: required`.
- **Setup link:** `cli.ts setup-link <profile>` stores the hash of a random 256-bit token (valid 24 hours) and prints `<APP_ORIGIN>/setup#<token>`. The token is in the fragment, so it is not sent to the server when the page loads. The page calls the passkey registration with the token as `context`. `resolveUser` accepts only an unused, unexpired token and returns that profile's user. `afterVerification` marks the token used in the same transaction that stores the passkey and creates the session; if it was used meanwhile, registration fails. The CLI refuses to make a link for a profile that has a passkey unless `--recover` is given.
- **Backup passkey:** right after setup, signed in, the app asks for a second passkey. A signed-in user with a fresh session may add passkeys, up to 4.
- **Routes:** a Hono allow-list in front of `/api/auth/*` passes only the passkey routes, `get-session` and `sign-out`. Everything else is 404, whatever Better Auth would do with it. `emailAndPassword` is off and there are no social providers or other plugins.
- **Cookies:** `Secure`, `HttpOnly`, `SameSite=Strict`, the `__Secure-` prefix, no cookie cache. Rate limits are kept in the database, with tighter rules for the passkey routes.
- **Tests on every upgrade:** a registration and a sign-in with the wrong origin fail; with the user-verification flag unset they fail; a used, expired or unknown setup token fails; every Better Auth route outside the allow-list is 404; no route creates a user.

## Connecting Google

1. The owner creates a connection (`gmail`), then `POST /api/connections/:id/connect`.
2. `execute` builds an `OAuthClientProvider` for the SDK: the client id and secret come from the config; tokens are read from and saved to `secrets`; the PKCE verifier, the state and the discovery state go to `oauth_flows`. When the SDK hands over the authorization URL, we set `scope` to exactly the catalogue's scopes and add `access_type=offline` and `prompt=consent`.
3. Google sends the browser to `/oauth/callback`; the page posts the query to `/api/oauth/finish`. `execute` finds the flow by the hash of `state` (it must belong to the same profile and not be expired), deletes it, and lets the SDK finish (it checks `iss` and exchanges the code).
4. The account address comes from the `id_token` in the token response. A connection that is already `connected` to one account refuses a sign-in with another.
5. `execute` fetches the tool list, stores the hash of each definition, and sets `connected`.

**Refresh.** The SDK refreshes the access token. `saveTokens` keeps the old refresh token when the answer has none. A refresh that Google refuses sets `needs_reauth`.

**Where tokens may go.** `execute` gives the SDK its own `fetch`, which refuses every redirect and allows only: the connection's origin (requests with the access token), and Google's sign-in and token hosts (`accounts.google.com`, `oauth2.googleapis.com`) for the OAuth requests. A request with an `Authorization: Bearer` header to any other origin throws before it is sent. Only `https` is allowed.

In tests the catalogue's URL and the allowed hosts point at `test/fake-google`. `GOOGLE_MCP_URL_FOR_TESTS` does the same for the Docker end-to-end test; the server logs a warning when it is set, and the connection's page always shows the real URL.

## Configuration

Read once, in `src/config.ts`, with a Zod schema. If a value is missing or wrong the server does not start (on Vercel every request then fails).

| Variable | For |
|---|---|
| `DATABASE_URL` | Postgres (the pooled URL on Neon). `DATABASE_URL_UNPOOLED` for migrations, if set. |
| `APP_ORIGIN` | The app's origin, for example `https://permit.example`. Also the passkey origin. |
| `MCP_ORIGIN` | The agents' origin. It must be another host name in production. If it equals `APP_ORIGIN` (development), host routing is off. |
| `PROFILES` | `name:Display Name,name:Display Name`. |
| `BETTER_AUTH_SECRET` | Signs session cookies. |
| `VAULT_KEY`, `HISTORY_KEY` | 32 bytes each, base64. Or `VAULT_KEY_FILE`, `HISTORY_KEY_FILE`. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | The OAuth client. Optional: without them no connection can sign in. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Push. Optional: without them no push is sent. |
| `CRON_SECRET` | The daily job's bearer token. |
| `CALL_LIFETIME_SECONDS` | Default 1200. |
| `HOLD_SECONDS` | Default 45, at most 50. |
| `PORT` | Node entry only. Default 8080. |

## Hosting

**Vercel.** One project. `src/index.ts` is the function. `vercel.json` sets the build command (build `web/` into `public/`, then run `migrate` with the unpooled URL), the security headers for static files (the same content security policy that `app.ts` sends), a rewrite of app routes to `index.html`, and the daily cron. Two production domains point at the project: one is `APP_ORIGIN`, the other `MCP_ORIGIN`.

**Docker.** `deploy/Dockerfile` builds `web/` and runs `node src/node.ts`, which also serves `public/`. `deploy/compose.yaml` adds Postgres. The container runs `migrate` when it starts and `prune` once a day from a timer in `node.ts`.

## Tests

- **Postgres** is real in every test that needs one. `scripts/test-db.sh` starts `postgres:17` in Docker on port 54329; each test file makes its own database and migrates it. Claims and limits are tested with real concurrent connections.
- **Fake Google** (`test/fake-google/`): an OAuth server (authorize, token with PKCE, refresh, an `id_token`) and a stateless 2026-07-28 MCP server with Google's `send_message` schema and confirmation flow, built from Google's guide. It records every request it gets, so a test can say "nothing reached the tool server". It has switches for: no confirmation, a second round, a changed tool definition, a `401` once, a `500`, a hang, a connection dropped after the send, and a rejected `requestState`.
- **MCP clients:** the SDK's own client talks to `/mcp/<profile>` over HTTP, in both protocol generations.
- **Passkeys:** a software authenticator (`nid-webauthn-emulator`) drives Better Auth's routes over HTTP.
- **Web:** Vitest and jsdom, as now.
- **Docker:** `scripts/e2e.sh` builds the image, starts Compose with the fake Google, and runs one send from request to result.

### Guarantees and their tests

Carried over from `docs/trust.md` at `rust-v1`, restated for v2. Each needs at least one test with a name that says it. Rows of the old list that were about agentgateway, its config, the stdio bridge or the deploy script have no v2 equivalent.

| # | Guarantee | Where |
|---|---|---|
| 1 | A held call reaches the tool server only after the owner approves it, and its result is recorded. | test/flow |
| 2 | A denied call never reaches the tool server, and the agent gets the reason. | test/flow |
| 3 | A rule can allow, ask or deny; the most specific wins; ties go to the stricter; the default is ask. | core/rules |
| 4 | A request that cannot be read never creates a call: a batch, a repeated key at any depth, an unknown field, an unknown method, a body over the limit, an inexact number. | test/mcp |
| 5 | Without a valid key nothing is read: no key, an unknown key, a disabled agent's key, a key of another profile at this address. | test/mcp |
| 6 | The agent's name on the card comes from its key, not from anything the agent sends. The key is never stored, logged or shown after creation. | test/mcp, test/api |
| 7 | An argument outside our schema (a draft id, a reply id, an HTML body, an attachment) is refused, and `reply` and `forward` do not exist. | test/mcp |
| 8 | A call that nobody decides expires, and a decision after its lifetime fails by the database clock. | core/calls |
| 9 | An approval is bound: it fails if the arguments, the tool definition, the connection, the account or the rule changed, and it cannot be used twice. Two approvals at once run the call once. | core/calls, test/flow |
| 10 | An approved call runs after the agent has gone, and `check_call` gives the result only to the agent that made the call. | test/flow |
| 11 | A crash or an unclear answer makes the call `unknown`, and nothing retries it. | execute, test/flow |
| 12 | Google's form is shown to the owner; only `ALLOW_ONCE` can be sent; a form we do not understand fails the call. | execute, test/flow |
| 13 | Every owner route refuses anyone without a session, and an agent key is not a session. | test/api |
| 14 | One profile's session cannot see or change another profile's calls, agents, connections, rules or subscriptions, and a push goes only to the call's profile. | test/api |
| 15 | Login: wrong origin and missing user verification fail; setup tokens work once; no other sign-in route exists; no request creates a user. | test/login |
| 16 | A token goes only to its connection's origin, never across a redirect. Sealed secrets do not open under another connection's id. | execute |
| 17 | Only `execute` reads the vault key and the `secrets` table. | test/boundaries |
| 18 | An agent over its limits is refused, and other agents are not. | core/limits, test/mcp |
| 19 | Push text names the agent, the connection and the tool, never the arguments. | core/notify |
| 20 | The card shows every field that will be sent, marks look-alike and invisible characters, and text that looks like HTML stays text. | web |
| 21 | Logs never carry arguments, results, keys or tokens. | test/flow (captures the log) |
| 22 | With the database down or the config wrong, every call is refused. | test/mcp |

## CI

Three jobs, none of which publishes anything:

- `server`: Node 24 and a Postgres service. `npm ci`, lint, type check, tests.
- `web`: as before.
- `e2e`: `scripts/e2e.sh`.

## Dependencies

Exact versions in `package.json`, a committed lock file, `npm ci` everywhere. None of the chosen packages has an install script; `npm ci --ignore-scripts` is used in CI and in the image so that a later one cannot add one unnoticed. A new release is taken after it has been out for a week, unless it fixes a security problem. `better-auth` and `@better-auth/passkey` always move together.

| Package | For |
|---|---|
| `hono`, `@hono/node-server` | The web framework; the Node entry. |
| `@modelcontextprotocol/server`, `client`, `hono` | MCP in both directions; OAuth to tool servers. |
| `better-auth`, `@better-auth/passkey` | Owner login. |
| `pg`, `@vercel/functions` | Postgres; `attachDatabasePool` on Vercel. |
| `zod` | Strict schemas. |
| `lossless-json` | JSON parsing that refuses duplicate keys and keeps numbers exact. |
| `canonicalize` | RFC 8785 canonical JSON, for hashes. |
| `web-push` | Push. |
| dev: `typescript`, `vitest`, `oxlint`, `nid-webauthn-emulator` | |

## Open points, settled in M0

- Whether Claude Code and Codex follow the receipt and `check_call` pattern.
- The real shape of Gmail's form for `send_message`, and how long a challenge lives.
- That the SDK's OAuth client works with Google's pre-registered client, sends our scope, and returns an `id_token`.
- That Vercel serves `public/` next to the function and two domains reach one deployment.
- Cold start, and what a 45 s hold costs on Neon.
