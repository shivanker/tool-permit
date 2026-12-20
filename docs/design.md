# tool-permit v2: design

This turns [plan-v2.md](plan-v2.md) into something to build from. The plan's decisions are settled; this document adds the detail. Where the two disagree, the plan wins and this document has a bug.

Scope: milestones M0 and M1 (one job: an agent asks to send an email from the owner's Gmail, and the owner approves it on a phone). The last section, "API connections", is the design of M2 (API keys for group-agent); it is being built.

## Facts the design rests on

Checked on 2026-11-29 against the documentation the plan links to.

- **Google's Workspace MCP servers are stateless and speak MCP revision 2026-07-28 only.** No `initialize`, no session. Every request carries the protocol version, client info and client capabilities in `params._meta`. Gmail is at `https://gmailmcp.googleapis.com/mcp/v1`.
- **`send_message` needs Google's confirmation flow.** The call answers `resultType: "input_required"` with one form (`approval_choice`, with choices such as `ALLOW_ONCE`, `ALLOW_TOOL_ALWAYS`, `DENY_ONCE`) and an opaque `requestState`. The client retries the same call with the same arguments, the `requestState` and the answer. A client that does not declare form elicitation gets error `-32021`. Google binds the challenge to the exact arguments. How long a challenge stays valid is not documented.
- **Google needs a pre-registered OAuth client** (no dynamic registration), with "Use this client for an AI-powered agent" ticked, `access_type=offline` and `prompt=consent`. The narrowest scope that can send is `https://www.googleapis.com/auth/gmail.send`.
- **MCP TypeScript SDK v2** is stable: `@modelcontextprotocol/server` and `client` 2.4.0, `@modelcontextprotocol/hono` 2.0.2. The server side is a per-request factory (`createMcpHandler`) with no session. The SDK does not check tokens, does not limit body size and does not refuse duplicate JSON keys; it drops fields it does not know. We do those checks before the SDK sees a request.
- **Better Auth 1.7.29** with `@better-auth/passkey`: a passkey can be registered without a session when `registration.requireSession` is false. Our `resolveUser` and `afterVerification` callbacks decide who may register, which is where the one-time setup link is checked. Release 1.7.16 fixed the advisory about origin and user verification in passkey checks.
- **Vercel** finds a Hono app at `src/index.ts` (default export) and runs it as one function with Fluid compute: many requests share an instance, the limit is 300 s, and waiting on I/O does not count as CPU time. Its documentation says files in `public/` are served by the CDN, but with the Hono preset every path reached the function (found by deploying, 2026-11-29), so the server serves the web app itself (see "Hosting"). Hobby cron jobs run once a day, and call the production deployment by its own address, not by a domain.
- **Neon** recommends `pg` with a pool and `attachDatabasePool` for Fluid compute. The pooled URL is PgBouncer in transaction mode: transactions with `SELECT ... FOR UPDATE` work; session locks and `LISTEN` do not. The free compute sleeps after 5 minutes idle.
- **Client timeouts:** Claude Code waits 60 s for the first byte of an HTTP tool call; Codex stops a tool call at 60 s by default. A 45 s hold fits both.

## Repo layout

```
package.json            the server package; exact dependency versions
vercel.json             build command, public/ included in the function, cron
src/
  index.ts              Vercel entry: export default app
  node.ts               Node entry for Docker: @hono/node-server
  cli.ts                migrate, setup-link, prune
  create-app.ts         builds the Hono app; the only file that wires the three modules together
  config.ts             the only file that reads process.env
  headers.ts            the security headers, on every answer
  static.ts             serves public/ (the web app) from memory, on the app host name
  db.ts                 pg pool and a transaction helper
  migrate.ts            runs migrations/*.sql in order
  core/                 shared code and types; holds no vault key
  submit/               agents: /mcp/<profile>
  decide/               the owner: /api/*, login, push subscriptions
  execute/              the only module that reads the vault key and the Google client secret
migrations/             plain SQL, numbered
test/                   integration tests, helpers, and fake-google/ (a fake Google for tests)
web/                    the approval app (Vite, React); built into public/
deploy/                 Dockerfile, compose.yaml, compose.test.yaml (with the fake Google), .env.example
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
- `process.env` appears only in `src/config.ts`. `loadConfig()` returns `{ shared, execute }`. `create-app.ts` hands `execute` (vault key, Google client id and secret) only to `createExecutor`.
- Only `src/execute/vault.ts` reads or writes the `secrets` table.
- Every `UPDATE` of `calls.status` is in `src/core/calls.ts`.

The interface, in `src/core/types.ts`:

```ts
interface Executor {
  /** Claims an approved call, sends it to the tool server once, and stores the outcome. Never throws for a tool-server failure. */
  run(profile: string, callId: string): Promise<void>
  /** `sessionId` is the owner session that asked; the finish must come from the same session. */
  startConnect(profile: string, connectionId: string, sessionId: string): Promise<{ authorizationUrl: string }>
  finishConnect(profile: string, sessionId: string, query: URLSearchParams): Promise<{ connectionId: string }>
  refreshTools(profile: string, connectionId: string): Promise<void>
  /** Deletes the connection's stored tokens. */
  forget(profile: string, connectionId: string): Promise<void>
}
type Runner = Pick<Executor, 'run'>
```

`submit` gets only `run` (the type `Runner`), so agent-facing code cannot reach the connection methods. `decide` gets the whole interface. The login has its own small interface, `Auth` in `src/decide/auth.ts` (`routes`, `getSession`, `passkeyCount`), so the rest of `decide` can be tested with a fake login. If the vault part moves to its own deployment later, this interface becomes an HTTP call and nothing else changes.

## Two keys

- **Vault key** (`VAULT_KEY`): seals `secrets` (Google tokens). Only `execute` has it.
- **History key** (`HISTORY_KEY`): seals call arguments, results and Google's confirmation forms. All three modules need it: `submit` stores arguments and returns results, `decide` shows both.

Both use AES-256-GCM from `node:crypto` through one helper, `src/core/seal.ts`: `seal(key, plaintext, aad)` and `open(key, sealed, aad)`. The sealed form is one version byte, a random 12-byte nonce, the ciphertext and the 16-byte tag. The associated data names the row and column, so a sealed value moved to another row does not open: `secret:<profile>:<connection id>:<kind>:<generation>` and `flow:<profile>:<connection id>:<state hash>` for the vault, `call:<call id>:<column>` for history.

## Tables

`migrations/0001_init.sql` is the source of truth. Every table except `profiles` has a `profile` column, and every query filters by it.

| Table | Columns that matter |
|---|---|
| `profiles` | `name` (short, `[a-z][a-z0-9-]*`), `display_name`. Synced from `PROFILES` by `migrate`. |
| `agents` | `id`, `profile`, `name`, `key_hash` (SHA-256 of the key), `disabled`, rate bucket (`tokens`, `tokens_at`). Never deleted, so history keeps its names. |
| `profiles` (more) | `policy_version`: every change to an agent, a grant, a rule or a connection of the profile adds one, in the same transaction. |
| `connections` | `id`, `profile`, `name`, `kind` (`gmail`), `url`, `status` (`new`, `connected`, `needs_reauth`), `account_sub` (Google's permanent id of the account; once set it never changes), `account` (the address, for display), `generation` (adds one at each sign-in), `tools` (cached tool list with a hash per definition), `tools_fetched_at` (the database time at which the fetch that produced `tools` began; a fetch stores its list only if it began later). |
| `secrets` | `connection_id`, `kind` (`oauth_tokens`, or `api_key` for an API connection), `generation`, `revision` (adds one at every write: a sign-in or a saved refresh; `migrations/0004_secret_revision.sql`), `sealed`. Deleted with the connection. |
| `oauth_flows` | `state_hash`, `profile`, `connection_id`, `session_hash` (the session that started it), `sealed` (PKCE verifier and discovery state, vault key), `expires_at` (10 minutes). |
| `grants` | `agent_id`, `connection_id`. |
| `rules` | `agent_id` or null, `connection_id` or null, `tool` or null, `action`. A tool needs a connection. One rule per combination. |
| `calls` | See the state machine. |
| `tool_changes` | `connection_id`, `tool`, `old_hash`, `new_hash`, `seen_at`, `acknowledged_at`. |
| `push_subscriptions` | `profile`, `endpoint`, `p256dh`, `auth`. |
| `setup_tokens` | `token_hash` (SHA-256 of the token), `profile`, `recover`, `expires_at` (24 hours), `used_at`. The token itself is stored nowhere. |
| `setup_tickets` | `ticket_hash`, `token_hash` (deleted with its token), `profile`, `nonce_hash`, `expires_at` (5 minutes). Only hashes. `migrations/0003_setup_tickets.sql`. |
| Better Auth's own | `user` (with a `profile` field the browser cannot set), `session`, `account`, `verification`, `passkey`, `rateLimit`. Generated by Better Auth's CLI into `migrations/0002_auth.sql`. |

All times are `timestamptz`. Every comparison with the clock uses Postgres `clock_timestamp()`: never the server's clock, and never `now()`, which is the time the transaction started and so is stale after a wait for a lock.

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

`id` (uuid), `profile`, `agent_id`, `connection_id`, snapshots for history (`agent_name`, `connection_name`, `connection_url`, `account`), `tool`, `tool_hash`, `args_sealed`, `args_hash`, `args_bytes`, `binding_hash`, `status`, `decision` (`approve`, `deny`), `decided_by` (`owner`, `rule`), `decided_at`, `deny_reason`, `rule_action` (what the rule said at submit), `approved_hash`, `created_at`, `expires_at`, `waiting_until`, `run_token`, `lease_until`, `dispatched_at`, `rounds`, `confirmation_id`, `confirmation_sealed`, `result_sealed`, `result_expires_at`, `error`, `finished_at`.

**The binding hash** is SHA-256 over the canonical JSON (RFC 8785) of `{ v: 1, profile, connection_id, connection_url, account_sub, tool, tool_hash, args_hash }`. `args_hash` is SHA-256 over the canonical JSON of the arguments. An approval names the binding hash the owner's screen showed.

### States

| State | Meaning | Ends? |
|---|---|---|
| `pending` | Stored; waiting for the owner. | |
| `approved` | The owner or an allow rule approved it. It has not started. | |
| `running` | One runner holds it, with a lease. | |
| `needs_confirmation` | Google answered with its form. Waiting for the owner's answer. | |
| `succeeded` | The tool server returned a result. | yes |
| `failed` | It certainly did not run. `error` says why. The agent may ask again. | yes |
| `denied` | The owner or a deny rule refused it. | yes |
| `expired` | Nobody approved, ran or confirmed it before `expires_at`. | yes |
| `unknown` | It may have run. tool-permit cannot tell. Never retried. | yes |

### Transitions

Each is a transaction of two statements: `SELECT ... FOR UPDATE` on the call's row, then `UPDATE ... WHERE id = $1 AND profile = $2 AND status = <from> AND <guard>`. If the update changes no row, the transition did not happen and the caller treats that as a refusal. The lock comes first because an `UPDATE` that had to wait for a row lock does not read the clock again: its guard would use the time from before the wait, and an approval that waited past the expiry would pass. After the explicit lock, the `UPDATE` starts after the wait.

Every transaction also sets two limits of the database itself (`src/db.ts`): a session that sits idle in a transaction for 15 s is ended, and a statement that waits 15 s for a lock fails. So a server that is frozen or killed in the middle of a transaction cannot hold a call's row or a profile's row for long. The agents' endpoint adds a third, `statement_timeout` of 5 s, to its own transactions (see "Limits").

A connection can be lost while a transaction holds it, also during `COMMIT`. pg then emits `error` on the client, and pg-pool takes its own listener off a client while it is checked out, so `tx` listens for it for as long as it holds the client (and `createPool` gives every client a listener, for the ones Kysely checks out for Better Auth): the process goes on, the waiting query fails, and the client is released with `release(true)`, which closes it. An error that came at or after `COMMIT` is marked, because the transaction may have committed.

If the answer to a `COMMIT` is lost (the connection breaks, a timeout fires), the transaction may have committed. `tx()` marks such an error (`commitWasAttempted`); an error without the mark came before the `COMMIT` was sent, so nothing was committed.

| From | To | Who | Guard and effect |
|---|---|---|---|
| (new) | `pending` | submit, rule is ask | Limits hold (below). `expires_at` is the time plus the lifetime. |
| (new) | `approved` | submit, rule is allow | The same limits and expiry. `decided_by = rule`. Submit then calls `run`. |
| (new) | `denied` | submit, rule is deny | `decided_by = rule`. No arguments are stored. |
| `pending` | `approved` | decide | Not expired, and `binding_hash` equals the hash from the screen. Sets `approved_hash`. Decide then calls `run`. |
| `pending` | `denied` | decide | Not expired. Stores the reason (at most 500 characters). |
| `needs_confirmation` | `denied` | decide | `confirmation_id` equals the one from the screen. Google is not called. |
| `approved` | `running` | execute (the claim) | Not expired, and every recheck below, in the same transaction. Sets a fresh `run_token`, `lease_until` 120 s ahead, and clears `dispatched_at`. |
| `approved` | `failed` | execute | A recheck failed. `error = recheck:<which>`. (An `approved` call past its time goes to `expired` instead.) |
| `running` | `running` | execute (the dispatch mark) | `run_token` matches and the lease has not passed; and, in the same transaction, the connection still exists in the profile, is `connected`, has the generation the claim read, and caches the call's `tool_hash` for the tool. Sets `dispatched_at`. Done immediately before each request to the tool server; if it changes no row, nothing is sent. |
| `running` | `succeeded`, `failed`, `unknown` | execute | `run_token` matches and the lease has not passed. Stores the sealed result or the error. |
| `running` | `needs_confirmation` | execute | `run_token` matches, the lease has not passed, Stores the sealed form and `requestState` and a fresh random `confirmation_id`; `rounds + 1`. The third form ends the call as `unknown` (`too_many_confirmations`): the owner answers at most two. |
| `needs_confirmation` | `approved` | decide | Not expired, `confirmation_id` equals the one from the screen, and the answer is `ALLOW_ONCE`. Clears `confirmation_id`, so one answer is used once, and sets `decided_at` again. Decide then calls `run`, which retries with the stored `requestState`. |
| `pending`, `approved`, `needs_confirmation` | `expired` | anyone (sweep) | `expires_at` has passed. |
| `running` | `failed` | anyone (sweep) | The lease has passed and `dispatched_at` is null: nothing was sent. `error = runner_stopped`. |
| `running` | `unknown` | anyone (sweep) | The lease has passed and `dispatched_at` is set. |

`sweep(profile)` runs the last three rows for the whole profile. It runs before the owner's reads (the card, the lists) and in the daily job. The agents' endpoint (the hold's reads and `check_call`) never runs it: reading one agent's call must not change other agents' calls or wait for their locks. It reads the call by profile, agent and id, and only if that call's time has passed locks it and runs the same three transitions for it alone (`settleCall`, with the same guards). Nothing depends on it for safety: every guard above checks the time itself, so a late approval fails even if no sweep ran, and a runner that was frozen past its lease can neither send (the dispatch mark fails) nor store an outcome.

**A call that stays `approved`.** If the server stops between the approval and the claim, the call is `approved` and nobody is running it. Two paths pick it up, and both are safe because the claim happens once: the owner's card shows "Approved, not sent" with "Send now"; and an agent's hold or `check_call` that finds a call `approved` for more than 10 s calls `run` itself.

### The rechecks at the claim

The claim is one transaction. It first locks the profile row `FOR SHARE` and the call row `FOR UPDATE`. Every change to an agent, a grant, a rule or a connection updates the profile row (`policy_version`), so such a change either finishes before the claim reads, or waits until the claim has committed. The claim then checks, against current data:

1. `status = approved` and it has not expired.
2. The agent exists, is enabled and belongs to the call's profile.
3. A grant from that agent to that connection exists.
4. The rule for (agent, connection, tool) resolves to the same action as at submit (`rule_action`).
5. The connection exists, is `connected`, and its `url` and `account_sub` equal the snapshots on the call.
6. The tool is in the catalogue, and the connection's hash for it equals `tool_hash`.
7. The arguments open with the history key, pass the catalogue schema again, and hash to `args_hash`. The binding hash computed from current data equals `binding_hash`, and for an owner's approval also `approved_hash`.
8. A call that has had a confirmation form still has it stored.

Any failure moves the call to `failed` and nothing is sent. The claim returns the connection's `generation`; the token used for the request must be of that generation.

A cached tool hash counts only if it is the hash of the cached definition stored next to it. The arguments that are stored and hashed are the canonical JSON of the value that passed the catalogue schema, not the agent's raw text.

**After the claim and before the request**, `execute` fetches the tool server's tool list (Google answers it without a token), records a changed definition in `tool_changes`, and compares the hash of the tool in the list that this fetch received with the call's once more (not the cache, which another fetch may have written in between). If the list cannot be fetched or the hash differs, the call ends as `failed` and nothing is sent. A list counts as what the tool server says now only if it came complete and unambiguous: the guard shows the SDK each page only once its body has ended normally and holds exactly one response, with the id of the page's request (see "What counts as failed, and what as unknown"); a list is never taken from a stream that breaks off, runs over the limit, or carries a second answer. One fetch of the list, all its pages together, has one deadline (20 s from its first request to the last byte of its last page), one byte budget (1 MiB) and at most 8 pages; past any of them it fails. (The SDK walks the pages itself, and would otherwise give each of up to 64 pages its own timeout and its own 1 MiB.) Of two overlapping fetches, the one that began later is stored: an older fetch that answers late does not put back a definition that a newer one replaced. So the definition is checked against what the tool server said a moment before the request. tool-permit cannot make Google run that exact revision; the guarantee is about the last definition it saw.

**The dispatch mark is the cut-off for the connection.** The run checks the stored tokens and the tool's definition before the mark, but those checks are separate statements; so the mark checks again, in its own transaction, what the run is about to send with. It locks the profile's row `FOR SHARE` first (as the claim does, so the two cannot deadlock), then the call's row, then reads the connection's row: it must exist in the profile, be `connected`, have the generation the claim read, and cache the call's `tool_hash` for the tool. A new sign-in moves the generation, a delete removes the row, and a stored tool list with another definition changes the cached hash; each of these takes the profile's row exclusively first, so it has either committed before the mark reads, and the mark refuses, or waits until the mark has committed. `forget` (the first half of a delete) moves the generation on in the transaction that deletes the tokens, so it is seen too. A change that commits after the mark does not stop the request that the mark let go.

### What counts as failed, and what as unknown

After the claim and the dispatch mark, `execute` sends one `tools/call` request, through `client.request` (the SDK's `callTool` helper can list the tools and send a call again by itself). The SDK's retries, reconnects and scope step-up are off. Every request goes out through `src/execute/http.ts`, which writes it to one new connection with `node:http`/`node:https` and never sends it again; Node's global `fetch` is not used, because it resends a request by itself (after HTTP `421`, as the Fetch standard says). The only second request is after an HTTP `401`, which means Google did not accept the first; it gets its own dispatch mark. The SDK refreshes a token only after such a `401`, so each expiry of the hourly access token costs one refused request. Before each request, the claimed generation must still be the stored one and the connection `connected`, so a `forget` or a new sign-in reaches a call in flight; and a refresh that the vault refuses to save (see "Connecting Google") throws inside the SDK, so the refreshed token is never used.

Each answer is read up to a fixed size (1 MiB from the MCP endpoint, 64 KiB from the token endpoint, discovery and the key list), also when it is chunked or streamed; a longer answer is cut off and treated like a broken one. (The pages of one tool list share one 1 MiB and one deadline: see "The rechecks at the claim".) Each request has an absolute deadline that also covers reading its body, not only the idle time between chunks (35 s for the MCP endpoint, behind the SDK's own 30 s; 5 s for the token endpoint; 3 s for the documents). When a run has its outcome, its guarded fetch is closed: nothing more is sent, and requests still being read are ended.

The whole run has a deadline of 90 s, inside the lease. The dispatch mark is the last thing before a request, and right after it the run checks its own clock: a process that was frozen past the deadline sends nothing, even though its mark is set. A freeze in the instant between that check and the request cannot be ruled out, so `unknown` means "it may have been sent, or may still be".

The outcome is decided per request that carried the call (`src/execute/fetch.ts` records how far each got, the id of the `tools/call` it carried, and the response it verified).

**The SDK sees an answer only once it is complete and verified.** The SDK settles a request with the first answer that matches and reads no further, it looks answers up by `Number(id)` (so `"1"`, `1.0000000000000001` or `1e0` would settle the request sent as `1`), and it reads JSON with `JSON.parse`, which keeps the last of two equal keys. So the guard reads every answer of the MCP endpoint whole, within the size limit and the deadline, before the SDK sees any of it, and hands the SDK a new `Response` of the same bytes only if all of this holds (`src/execute/answer.ts`):

- the body ended as HTTP says a body ends: not cut, not over the limit, not past the deadline;
- for a `2xx` or a `400` (the statuses whose body the SDK reads as the answer), the body is UTF-8 and holds exactly one JSON-RPC response, with exactly the id that was sent, of the same type. JSON is read strictly (a key repeated at any depth refuses it), and a numeric id counts only if its source text is that integer;
- as JSON (`application/json`, or any `400`): the body is that one response;
- as an event stream (`text/event-stream`, for a `2xx`): the stream ends at an event boundary (an unfinished last event, which the SDK's parser drops without a word when the body ends, refuses the whole answer); every `message` event's data reads strictly; among them is exactly that one response; notifications may come with it. A second response, a response with another id, a request from the server, or data that does not read refuse it. The grammar accepted is a strict subset of Server-Sent Events, written out in `answer.ts`: lines end with LF or CRLF; comments; the fields `data` (several lines joined), `event`, `id` and `retry` (digits; both ignored), and no others; an event of another type than `message` is skipped, as the SDK skips it. A `2xx` of any other content type is refused.

Otherwise the request throws and the SDK has seen nothing of it: the call is `unknown`, with the reason (`foreign_response`, `stream_broken`, `bad_event`, `bad_response`, `no_answer`, `server_request`). Statuses that carry no answer (`401`, `403`, `500`, ...) are handed on as they came, also read whole first. So whatever the SDK settles the request with is the response the guard verified, and nothing that follows it can change it. `execute` checks that once more (a result the SDK accepted must be the verified result of the last request; a JSON-RPC error counts only with the code of the verified error), and reads the outcome from the verified raw result: the SDK's decoded copy drops fields it does not expect.

- **`succeeded`:** a result with `resultType: complete` and no `isError`.
- **`needs_confirmation`:** `resultType: input_required` with exactly the form we understand (see below).
- **`failed`**, only for these, where nothing can have been sent:
  - nothing was sent: a check before the request failed, the dispatch mark was refused (also because the connection changed: see "The dispatch mark is the cut-off"), the generation moved or the vault refused a refresh, there is no usable token (the refresh failed, so the connection becomes `needs_reauth`), or the connection was never made (DNS, connection refused, a certificate that does not check out: by a fixed list of error codes, and only if the connection was not established);
  - HTTP `401` twice, or `403`;
  - a JSON-RPC error that refuses the request itself, with the code of the one response that the guard verified (an error that the SDK made itself does not count): invalid params (`-32602`), unknown method or tool (`-32601`), a missing capability or a header or version mismatch (`-32020` to `-32022`);
  - an error result whose single `ErrorInfo` has the domain `mcp.googleapis.com` and the reason `UserDeniedAction` or `AdminPolicyBlock` (looked up in a `Map`, so a reason such as `__proto__` finds nothing).
- **`unknown`:** everything else. Any other error result (the tool may have sent the mail and then failed), any other `input_required`, any other HTTP status (`421` included), an answer that the guard did not verify (another id, a second answer, a repeated key, a stream that did not end at an event boundary or broke off), an answer over the size limit, a timeout (30 s) or a request past its deadline, a connection that broke after the request was written, a response we cannot parse, an exception we did not expect. If the tool server gave an error text, it is kept and shown to the owner and the agent.

The list of `failed` cases is an allow-list. When in doubt, the outcome is `unknown`.

An answer counts only as the tool server wrote it. A numeric `id` and an error's `code` are read from their text, so a number that would merely round to ours is not ours. Only HTTP 200 (and 400, with a JSON-RPC error) carries an answer: any other 2xx to a request is refused, because 206 is a part of an answer and 202 or 204 promise none. A notification of a shape that the SDK would throw away refuses the whole answer, since the two readers would otherwise disagree about what came before the response. A page of the tool list that names a continuation cursor a second time refuses the list: a list that goes round in a circle is never stored as the whole list.


### Google's confirmation form

- `execute` declares form elicitation and handles `input_required` itself; the SDK's automatic answering is off.
- It accepts a form only if it has one input request, of method `elicitation/create`, mode `form`, with one string property named `approval_choice` whose `enum` contains `ALLOW_ONCE`, that property and nothing else required, and a non-empty string `requestState`. Otherwise the call is `unknown`. A retry without a stored `requestState` is refused before anything is sent.
- Each form gets a fresh `confirmation_id`. The owner's answer must name it, so an answer to the first form cannot be taken for the second.
- The owner's screen shows Google's `message` as plain text (no Markdown rendering, no links) and two buttons: Google's label for `ALLOW_ONCE`, and "Don't allow".
- The API accepts only `ALLOW_ONCE` or a refusal. The server never sends any other choice, so "always allow" cannot be chosen by any path. Nothing answers the form without the owner.
- "Don't allow" moves the call to `denied` without calling Google; the challenge lapses.
- If Google says when a challenge ends, `expires_at` is moved earlier to that time.
- The retry sends the same arguments, the stored `requestState` unchanged, and `inputResponses`. If Google answers with a new form, that is a new round.

### Limits

Enforced in Postgres, in the transaction that inserts the call, with the agent's row locked. They apply to calls that a rule allows as well as to held ones. Calls whose `expires_at` has passed do not count, whether or not a sweep has run:

- At most 5 open calls per agent (`pending`, `approved`, `running`, `needs_confirmation`).
- At most 512 KiB of arguments in an agent's open calls.
- A request budget per agent: 60 requests, refilled at 1 a second. Every MCP request takes one. Its `UPDATE` waits for the agent's row lock, so it runs in a transaction with the endpoint's 5 s statement limit; a timeout is a 503, never a pass.
- A request body is at most 256 KiB, and must arrive within 5 s (or 408).
- Each statement of the agents' endpoint may take 5 s. In its transactions this is `SET LOCAL statement_timeout`, which Postgres enforces and which works through PgBouncer in transaction mode (a session-level `SET` lands on whichever server connection ran it, and pg's own `statement_timeout` option is a startup parameter, which PgBouncer refuses). A statement that can wait for a row lock runs in such a transaction, even alone (setting and clearing `waiting_until`). A plain `SELECT`, which never waits for a row lock, has a limit kept by the server process instead (pg's `query_timeout`). `statement_timeout` bounds work inside Postgres, not a connection that stays open and stops answering, so in a transaction with a statement limit every round trip (`BEGIN`, each statement, `COMMIT`, `ROLLBACK`) also has pg's `query_timeout` of the limit plus 1 s; a round trip that runs out of it closes the connection, and one at `COMMIT` keeps the "commit was attempted" mark. So a request ends at most a few statements' time after its hold's deadline, also when its client has gone.
- An address is at most 254 characters, and is checked in time linear in its length: the length check stops the checks, and the expression has no two repetitions that can match the same character. The arguments are checked before `createCall` takes any lock.

A call over a limit is refused with an error result and creates no row.

### Pruning

Every read of a result checks `result_expires_at` itself, so a late job does not keep a result readable: after that time the owner and the agent get "it succeeded; the result is no longer kept".

`prune()` (the daily job, and `cli.ts prune`): sweeps; clears `result_sealed` after `result_expires_at` (24 hours after it finished); clears `args_sealed` and `confirmation_sealed` 30 days after a call finished; deletes expired `oauth_flows` and `setup_tokens`. The decision record (who, what tool, when, the hashes, the outcome) stays.

## The MCP endpoint: `/mcp/<profile>`

Built on `@modelcontextprotocol/server` with a low-level server made per request. Requests of revision 2026-07-28 go to `createMcpHandler`; older ones (which Claude Code and Codex may still speak, with `initialize`) go to the SDK's per-request transport without a session, chosen by the SDK's own `isLegacyRequest`. Both answer in JSON, not streams. On 2026-07-28 the SDK itself refuses a request whose `MCP-Protocol-Version`, `Mcp-Method` or `Mcp-Name` header disagrees with its body.

Every refusal before the SDK is a JSON-RPC error body with the matching HTTP status (400, 401, 403, 405, 408, 413, 415, 429, 503).

A request passes these steps in order. A failure at any step ends the request.

1. **Host.** The request's host is the MCP host name. On that host name every path except `/mcp/<profile>` is 404. On the app host name `/mcp/*` is 404.
2. **Method and headers.** Only `POST`. A request with a `Cookie` or an `Origin` header is refused (403): no browser may drive this endpoint.
3. **Key.** `Authorization: Bearer tpk_<43 characters>`. The server looks up the SHA-256 of the key. The agent must exist, be enabled, its profile must equal the profile in the path, and that profile must be in the configuration. Every well-formed key and profile runs the same one query (membership in the configuration is decided after it, so a profile that is not configured is not told apart, with the database down, by a 401 instead of a 503), and every failure gives the same 401, before the body is read.
4. **Budget.** One request from the agent's budget, or 429. If the budget cannot be read within the statement limit, 503.
5. **Body.** At most 256 KiB (a declared `Content-Length` over it is refused before anything is read), within 5 s, and valid UTF-8. `src/core/strict-json.ts` reads it twice: `jsonc-parser`'s visitor (comments and trailing commas off) walks it and refuses a key that repeats in one object, at any depth and whatever the values; then `JSON.parse` parses it. A number at `id` or at `params.requestId` is decided on its source text: it must be `0` or `-?[1-9][0-9]*` within ±(2^53 − 1), because text such as `1.0000000000000001` or `1e-400` becomes a safe integer as a double. One object, never a batch.
6. **Method list and envelope.** `tools/list`, `tools/call`, and what the protocol itself needs: `server/discover`, `initialize`, `notifications/initialized`, `ping`, `notifications/cancelled`. Anything else gets `-32601`. Each method has its own strict Zod schema, which refuses unknown fields: a request has `jsonrpc`, `id` (a string, or an integer a double holds exactly), `method` and `params`; a notification has no `id`. For `tools/call`, `params` may hold only `name`, `arguments` and `_meta`, and `arguments` may not have a key `__proto__`, `constructor` or `prototype` at any depth (the installed Zod's record parser, which the SDK runs on `arguments`, leaves out an own `__proto__`). `_meta` may hold anything: it is never forwarded.
7. **The SDK** gets the body we parsed (`parsedBody`), not the bytes, so it cannot read the request differently from us. The `tools/call` handler takes the name and arguments from our parse, carried in the request's context, not from the SDK's copy of `params`.

Only `name` and the validated `arguments` ever reach a tool server. Headers, `_meta` and everything else an agent sends stop here.

**`tools/list`** returns, in a fixed order:

- For each connection that is granted to the agent and `connected`: each catalogue tool whose rule is not deny, named `<connection name>__<tool>`, with our input schema, a description that says the call waits for the owner and may return a receipt, and no output schema.
- `check_call`, with input `{ id: string }`.

**`tools/call` for a tool:**

1. Find the connection and tool from the name, with one query: it must be granted, connected, in the catalogue and in the connection's cached tool list (as `tools/list` shows it); every other case gets the same "no such tool" at once, before the arguments are checked and before any lock. Make the call's id. Validate the arguments with the catalogue's strict schema, before any lock. Then, in the transaction, check everything again under the locks and resolve the rule.
   If the answer to the transaction's `COMMIT` is lost, the call may exist: the endpoint reads it once (as `check_call` would); if that read fails too, the agent gets the id and "it is not certain whether this call was stored; do not send it again yet; call `check_call` with the same agent key; if you cannot, ask the user before you send it again". Only an error before the `COMMIT` was sent gives "nothing was stored".
2. Deny: record a `denied` row without arguments, return an error result.
3. Allow: insert as `approved`, call `Executor.run`, return the outcome.
4. Ask: insert as `pending` (with limits), send a push to the profile's devices, then hold.
5. **The hold:** until 45 s after the request arrived, read the call's status with backoff (250 ms, growing by half, at most 2 s). Stop when the status is final, or when the client goes away. `waiting_until` is set to the hold's end (kept if another request already holds the call until later), and when the hold ends for any reason it is cleared if it still holds this hold's own time, so the owner's card knows whether an agent is waiting. One column cannot remember every hold: if the hold whose time is stored ends first while another with an earlier time still holds the call, it clears the time, and the other hold writes its own time back at its next poll, when it reads a stored time earlier than its own or none. The card is then wrong until that hold's next poll: normally within 2 s, but a hold that started a run of the call itself (an approved call that nobody had claimed) polls again only when that run ends or the hold's deadline passes, so the card can be wrong for as long. A poll is one statement (`pollAgentCall`) unless the call's time has passed, so a hold that nobody answers costs about 40 statements. Each statement has the 5 s limit from "Limits". The 45 s are measured on the server, as the length of one request; they are never compared with a time in the database.
   A run that the request itself starts (an allow rule, or an approved call that nobody is running) is also given only until the hold's end: the agent then gets the in-progress receipt and the run goes on. On Vercel the entry hands such a run to `waitUntil`, so the instance is not frozen under it.
6. Answer by status:

| Status | Result for the agent |
|---|---|
| `succeeded` | Google's `content` (and `structuredContent`). |
| `denied` | Error result: the owner denied it, with the reason. "Do not retry this call. Ask the user how to continue." |
| `expired` | Error result: it expired before it completed (not approved, run or confirmed in time); the tool server did not perform its action. |
| `failed` | Error result: the tool server did not perform its action, with the reason. It does not claim that nothing reached the tool server. |
| `unknown` | Error result: it may have been sent, with the tool server's error text if there was one. "Do not retry. Ask the user to check the Sent folder." |
| `succeeded`, result no longer kept | It succeeded; the result is no longer kept. |
| not final | The receipt. |

**The receipt** is a normal (non-error) result. It says what was true when the call was last read, since the state can change while the answer travels. For `pending`: at the last check, the owner had not decided and the call had **not** run. For `approved`, `running` and `needs_confirmation`: the call is in progress and its outcome is not known yet. Both say: do not call the tool again for the same request, because that would create a second one; call `check_call` with this id to get the outcome.

**`check_call`** finds the call by id, agent and profile together. Another agent's id, another profile's id and a made-up id all give the same "no such call" error. That answer is certain for this agent: before it, the store waits for the agent's row lock, which a creation of this agent's holds until its commit is complete and visible. So it also settles an uncertain commit. It is not certain for anyone else, because another agent's call reads exactly like a missing one (and the same client may come back with another key). So the text gives the permission to send again only to the agent key that got the "not certain" answer, for that exact id, and otherwise tells the agent to ask the user. It holds like a tool call (up to 45 s) and answers with the same table. It never sends a call a second time, but it can start the one run of an approved call that nobody is running. It never runs the profile-wide sweep (see the sweep above).

Errors inside the server give an error result that does not claim the call did not run, unless the server knows that.

## The owner's API: `/api/*`

JSON only. Served on the app host name. The shape of every request and answer is in `src/decide/api-types.ts`. Every route except `/api/health`, `/api/auth/*` and `/api/cron/daily` needs a session; the profile comes from the session and every query filters by it. Every request other than `GET` needs `Content-Type: application/json` (also one without a body, such as a `DELETE`) and an `Origin` header equal to the app origin, and its body may be at most 64 KiB and is read strictly: a repeated key or an unknown field is refused. This is our own small middleware: Hono's `csrf` middleware checks only form content types, so it would let a JSON request through. An id that belongs to another profile answers 404, the same as an id that does not exist. An error answer is `{ error, code }`; the codes of each route are listed in `api-types.ts`. A profile may have at most 20 agents, 10 connections and 10 push devices.

| Route | Does |
|---|---|
| `GET /api/health` | `{ ok: true }`. No database. |
| `GET /api/me` | Profile, display name, passkey count, VAPID public key. 401 when signed out. |
| `GET /api/calls?view=open\|history&before=<cursor>` | Cards without bodies. `open` is `pending`, `approved`, `running`, `needs_confirmation`. |
| `GET /api/calls/:id` | The full card: agent, connection, account, tool, arguments, binding hash, status, times, whether an agent is waiting, Google's form if any, the result if kept. |
| `POST /api/calls/:id/approve` `{ bindingHash }` | `pending` to `approved`, then `Executor.run`. For a call already `approved` it only runs it. Answers with the card after the run, which may now show Google's form. |
| `POST /api/calls/:id/deny` `{ reason?, confirmationId? }` | To `denied`. A call in `needs_confirmation` needs the `confirmationId`. |
| `POST /api/calls/:id/confirm` `{ confirmationId, choice: "ALLOW_ONCE" }` | `needs_confirmation` to `approved`, then `Executor.run`. |
| `GET /api/agents`, `POST /api/agents` `{ name }` | List; create. Creating answers with the key once. It is never shown again. |
| `POST /api/agents/:id/disable`, `/enable` | |
| `PUT /api/agents/:id/grants` `{ connectionIds }` | Replaces the agent's grants. |
| `GET /api/connections`, `POST /api/connections` `{ kind, name }` | List (with tools, tool changes and status); create as `new`. |
| `POST /api/connections/:id/tool-changes/acknowledge` | Marks the connection's tool changes as seen. |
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
- **Setup link:** `cli.ts setup-link <profile>` stores the SHA-256 of a random 256-bit token (valid 24 hours) and prints `<APP_ORIGIN>/setup#<token>`. It refuses a profile that is not in `PROFILES`. The token is in the fragment, so it is not sent to the server when the page loads; the page removes it from the address bar and keeps it only in memory.
- **Setup ticket:** the passkey plugin carries `context` in the URL of the options request and stores it, as it is, in the `verification` table. So the token is never the `context`. On "Create a passkey" the page posts `{ token }` to `POST /api/auth/setup/start` (our route, not Better Auth's: JSON content type and the app's `Origin` required, at most 1 KiB, exactly that one key). It checks the token: unused, unexpired by the database clock, of a configured profile, and, for an ordinary token, only while the profile has no passkey. If it is good, it stores a ticket (256 random bits, valid 5 minutes) as its SHA-256 in `setup_tickets`, with the SHA-256 of a random nonce, sets the nonce as a cookie (`HttpOnly`, `SameSite=Strict`, `Secure` and `__Secure-` except on `http://localhost`, `Path=/api/auth`, `Max-Age=300`), and answers `{ ticket }`. A browser that already has a session (of any profile, even a removed one) gets `409 { code: 'signed_in' }`, and the page tells the owner to sign out first (it offers a sign-out there, and goes on with the same link once the server confirmed it). Every other refusal is the same `401 { error: 'not allowed' }`. It is rate limited by Better Auth's own limiter (10 a minute per client): the limiter is not exported, but it runs on every request Better Auth's handler gets before it looks for an endpoint, so the route sends a stand-in request with the same path and client address through it, which Better Auth counts and then answers 404. The page then calls `addPasskey({ context: ticket, createSession: true })`. What reaches a URL and `verification.value` is a ticket that dies in 5 minutes and is useless without the cookie; the ticket is not a session and gives nothing by itself.
- **The ticket check:** `resolveUser` accepts only a ticket that is unexpired, whose nonce hash matches the request's nonce cookie, and whose token is still good as above; it returns that profile's user. `afterVerification` runs in the transaction that stores the passkey and creates the session. It locks the profile's user row, checks all of it again, and marks **every** unused token of that profile used and deletes the profile's tickets; if any check fails, registration fails and nothing is stored. An ordinary token works only while the profile has no passkey, so a second link made before the first was used is dead once the first is used. A registration that carries a ticket as `context` while the browser has a session is refused: with a session the plugin registers for the session's user and ignores the ticket, so the link would stay unused, revoke nothing, and could add the passkey to another profile.
- **Recovery:** a recovery token (`setup-link --recover`) works when passkeys exist and is not held to the limit of 4. It is for a lost or stolen device: when one is used, `afterVerification` deletes every passkey and every session of the profile, in the same transaction and before the new passkey is stored. An ordinary enrolment and a signed-in add delete nothing. A sign-in that is in flight cannot outlive it: the plugin finds and verifies the credential and inserts the session in separate steps with no transaction, so our wrapper around `POST /passkey/verify-authentication` keeps a copy of the body and, only once Better Auth has answered 200 with a session, reads the credential id from it (strict JSON; a refused or rate-limited request costs no parse of ours) and checks, in one statement, that the session is there and the credential still belongs to its user. A recovery that committed before the check deleted the credential; one that commits after it deletes the new session with the others. If the check refuses or fails, or the credential id could not be read from the body, the session is deleted and the answer is a 401 without the cookie. Better Auth gets every request first, also one whose body we cannot read, so its rate limiter counts it; only a 200 that passed the check keeps its `Set-Cookie` headers, and every other answer of the route loses them.
- **Backup passkey:** right after setup, signed in, the app asks for a second passkey. A signed-in user with a fresh session (made less than 10 minutes ago) may add passkeys, up to 4. With `requireSession` false Better Auth applies no freshness check of its own, so `afterVerification` checks it under the same lock: one `DELETE ... RETURNING` claims the old session (there, of this user, fresh and unexpired by the database clock) and ends it, so a sign-out that commits meanwhile makes the add fail. The new session replaces the old one. Registration options made in one session cannot be verified in another (Better Auth binds them to the session).
- **The transaction:** the passkey plugin opens its transaction only when the request sets `createSession: true`, so the web app sends it on every `verify-registration`, and a registration without it is refused. Better Auth does not hand the transaction to `afterVerification`; the Kysely instance we give it records each open transaction, and our checks run on that one.
- **Removed profiles:** a profile that is no longer in `PROFILES` keeps its rows for history but gives nothing. `getSession` returns null for its sessions, a database hook refuses to create a session for it (so its old passkeys cannot sign in), and its setup tokens and tickets are refused. Better Auth's own `GET /get-session`, `GET /passkey/list-user-passkeys`, `GET /passkey/generate-register-options` and `GET /passkey/generate-authenticate-options` answer its sessions exactly as signed out, so no credential id of it is listed (the wrapper hands Better Auth the request with only the setup nonce cookie, which keeps the signed-out ticket flow working); `POST /sign-out` still ends them. `migrate` deletes its sessions and unused setup tokens; its passkeys stay, so that if the profile is put back its owner can sign in again.
- **Sign-out:** Better Auth's sign-out catches a failed delete, clears the cookie and answers success. Our wrapper reads the session first, lets Better Auth sign out, then checks that the session row is gone; if it is not, or anything cannot be read, it answers 500 without Better Auth's cookie-clearing headers, so the browser keeps its cookie and can try again. The web app shows the signed-out screen only after the server confirmed the sign-out; otherwise it says it failed and stays signed in.
- **Routes:** a Hono allow-list in front of `/api/auth/*` passes exactly these, by method and path: `POST /setup/start` (ours, handled before Better Auth), `GET /passkey/generate-register-options`, `POST /passkey/verify-registration`, `GET /passkey/generate-authenticate-options`, `POST /passkey/verify-authentication`, `GET /passkey/list-user-passkeys`, `GET /get-session`, `POST /sign-out`. Everything else is 404, whatever Better Auth would do with it. A request to Better Auth may have a body of at most 64 KiB (the owner API's limit does not cover `/api/auth`, which is mounted before it), and `POST /setup/start` at most 1 KiB. Both limits count the bytes that arrive, whatever `Content-Length` says (a declared length over the limit is refused before anything is read). `emailAndPassword` is off and there are no social providers or other plugins.
- **Cookies:** `Secure`, `HttpOnly`, `SameSite=Strict`, the `__Secure-` prefix, no cookie cache (not `Secure` on `http://localhost`, where browsers would drop it). Rate limits are kept in the database, per client IP from `X-Forwarded-For`: 60 a minute, 10 a minute on the passkey routes and on `/setup/start`. Better Auth's origin and CSRF checks are set on explicitly, because it turns the origin check off when `NODE_ENV` is `test`.
- **Tokens of the earlier version:** before setup tickets, the page passed the token itself as `context`, so it may be in a request log or a `verification` row. `migrations/0005_retire_setup_tokens.sql` marks every unused setup token used, once, deletes the tickets and every row of `verification`. Setup links needed after that deployment must be made after it.
- **Pruning:** `pruneLogin()` in `src/decide/auth.ts`, for the daily job, deletes expired `verification` rows, expired sessions, expired setup tickets, and `rateLimit` rows older than a day. Nothing depends on it for safety.
- **Tests on every upgrade:** a registration and a sign-in with the wrong origin fail, and a registration for the right origin but another relying-party id fails; with the user-verification flag unset they fail; a used, expired or unknown setup token fails, and so does the raw token as `context` or a ticket without its cookie, with another browser's, expired or used twice; registration options verified in another session fail; a setup or recovery link in a signed-in browser fails; a sign-in held between its credential check and its session insert while a recovery commits gets no session; every Better Auth route outside the allow-list is 404; no route creates a user; the raw setup token is in no column the flow wrote.

## Connecting Google

1. The owner creates a connection (`gmail`), then `POST /api/connections/:id/connect`.
2. `execute` builds an `OAuthClientProvider` for the SDK: the client id and secret come from the config; tokens are read from and saved to `secrets`; the PKCE verifier, the state and the discovery state go to `oauth_flows`. When the SDK hands over the authorization URL, we set `scope` to exactly the catalogue's scopes and add `access_type=offline` and `prompt=consent`. The authorization server is fixed in `src/execute/google.ts` (Google's, or the fake in tests); it is not taken from the tool server's metadata, so a tool server cannot send a sign-in elsewhere. No `resource` parameter is sent: Google documents no support for it.
3. Google sends the browser to `/oauth/callback`; the page posts the query to `/api/oauth/finish`. `execute` deletes the flow row whose `state_hash`, profile and session match and which has not expired, and continues only if that deleted exactly one row. Then the SDK finishes (it checks `iss` and exchanges the code).
4. **The new tokens are staged, not stored.** During the finish, the provider's `saveTokens` keeps them in memory. `execute` verifies the `id_token` with `jose` against Google's keys (issuer, audience, expiry) and reads `sub` and `email`.
5. A sign-in that returns no refresh token is refused. One transaction then publishes the sign-in: the connection's `account_sub` must be empty or equal to this `sub` (it stays pinned through `needs_reauth`, until the connection is deleted); it sets `account_sub`, `account`, `status = connected`, `generation + 1`, bumps `policy_version`, and writes the sealed tokens under the new generation. If the account differs, nothing is stored and the old tokens stay as they were.
6. `execute` fetches the tool list and stores the hash of each definition. A connection's first list is not recorded in `tool_changes`; later differences are.

**Refresh.** The SDK refreshes the access token, after a `401`, one refresher of a connection at a time. A run remembers the generation and the `revision` of the tokens it read. After the `401`, it takes the connection's refresh lock (a transaction-scoped advisory lock, so it works through PgBouncer in transaction mode and ends with the transaction however it ends) and reads the stored tokens again: if their revision moved on, another run has refreshed meanwhile, and this run uses those tokens without a refresh of its own. Otherwise the SDK refreshes, and `saveTokens` writes on the same transaction, before the lock is let go: only if the connection still has that generation and is `connected`, and the stored tokens are still that revision, with the connection's row locked like a sign-in locks it. So a refresh that finishes after a new sign-in or a `forget` cannot overwrite it: the save is refused, the refreshed token is not used, and the call is `failed` (the first request got `401`, the second never left). And a refresh that Google refused because another run's refresh rotated the refresh token cannot happen while that run has not saved: the second run waits for the lock, then finds the newer tokens. The lock is held while the refresh request is out, in a transaction that Postgres ends after 15 s idle and that another run waits for at most 15 s; the guard's deadlines for the requests the SDK may send then (the token endpoint, and the protected-resource metadata if the stored discovery lacks it) keep it to about 11 s. If a limit is passed anyway, nothing is saved and the call is `failed`. The old refresh token is kept when the answer has none. A refresh that Google refuses first reads the stored tokens again, on the refresh lock's own transaction (the runs waiting for the lock may hold every other connection of the pool): if another call saved newer ones of the same generation, the SDK tries once more with those. Otherwise the connection becomes `needs_reauth`, only for the same generation and revision.

**Pinned endpoints.** `src/execute/google.ts` holds Google's OAuth endpoints as exact URLs: the discovery documents (`https://accounts.google.com/.well-known/oauth-authorization-server`, which Google answers 404, and `/.well-known/openid-configuration`), the authorization endpoint (`https://accounts.google.com/o/oauth2/v2/auth`), the token endpoint (`https://oauth2.googleapis.com/token`) and the key list (`https://www.googleapis.com/oauth2/v3/certs`). What discovery returns must name exactly these, or the sign-in fails (checked when the SDK saves the discovery state and when stored state is read). The `id_token` is checked against the pinned key list.

**Where tokens may go.** `execute` gives the SDK its own `fetch` (`src/execute/fetch.ts`), which refuses every redirect, every query string and every URL but these exact ones, each with one method and one content type: the connection's URL (the MCP endpoint), `POST` with JSON; the pinned token endpoint, `POST` with a form; the tool server's protected-resource metadata (the two URLs the SDK tries), the discovery documents and the key list, plain `GET`s without a body. The rule is chosen by the URL, never by how the caller built the body, so a form written as a string is held to the same rule as one written as `URLSearchParams`. The access token (`Authorization: Bearer`) goes to the connection's URL and nowhere else; client authentication (any other `Authorization` header) and forms (a code, a PKCE verifier, a refresh token, the client secret) go to the token endpoint and nowhere else; the documents get no credentials. `Host`, `Cookie`, `Proxy-*` and connection-level headers that a caller supplies are dropped, so Node derives `Host` and the TLS server name from the pinned URL. Only `https` is allowed. An unsuccessful answer of the token endpoint is cut down to `{"error": code}` (a recognised OAuth code, else `server_error`) before the SDK reads it, because the SDK writes the provider's error text, or the raw body, to `console.warn`.

In tests the catalogue's URL and the allowed hosts point at `test/fake-google`. `TEST_GOOGLE_BASE_URL` does the same for the Docker end-to-end test. The config accepts it only when `APP_ORIGIN` is `http://localhost` or `http://127.0.0.1`, which no real deployment can use (passkeys need the real origin); otherwise the server does not start.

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
| `TRUST_PROXY` | Node entry only. `1` when a reverse proxy in front sets `X-Forwarded-For` to the client's address. Default off: the Node entry removes the client's `X-Forwarded-For`, `Forwarded` and `X-Real-IP` and sets `X-Forwarded-For` to the socket's peer address. |
| `SKIP_MIGRATE` | Node entry only. `1` skips the migrations at start. Default off. |

## Hosting

The same code serves the same answers on Vercel and in Docker. `docs/deploy.md` is the guide for setting up either.

**The web app is served by the server**, not by a CDN or a second web server, so that one set of headers covers every answer. `src/static.ts` reads `public/` (the built `web/`) once at start-up into a table in memory, keyed by URL path, with a fixed table of content types; dot files, links and unknown types are left out. On the app host name only, a `GET` or `HEAD` of a path in the table answers that file; any other path shaped like one of the app's pages (plain segments, none starting with a dot, the last without a dot, not under `/api/` or `/mcp/`) answers `index.html`, which shows the page. Everything else goes on to the routes and is a 404. A request never touches the file system, so no path can leave `public/`, and there is no directory listing. Files under `/assets/` (named by Vite after their content) have `Cache-Control: public, max-age=31536000, immutable`; the rest (`index.html`, `sw.js`, the manifest, icons) `no-cache`, with an `ETag` for a 304. If `public/` is missing, the server starts, logs `static_files_missing` once, and the app's paths are 404.

**Security headers** are set by one middleware, `src/headers.ts`, on every answer, after the rest of the app made it (so also on 404s, errors and refusals of the host check):

- App host name: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, a `Permissions-Policy` that turns off every browser feature the app does not use (passkeys and clipboard writing stay on for its own origin), and `Strict-Transport-Security: max-age=63072000` when `APP_ORIGIN` is https. `Cache-Control: no-store` on every answer under `/api/` and on any answer that set no caching of its own.
- Agents' host name, and any other: `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.

**Host names.** The check in `create-app.ts` passes `/mcp/*` on the MCP host name and everything else on the app host name, with one exception: Vercel's cron calls `/api/cron/daily` with `Host` set to the production deployment's own address (`<project>-<id>-<team>.vercel.app`), which changes with each deployment. Vercel names that address in `x-vercel-deployment-url`, and replaces that header if a client sends it. A `GET /api/cron/daily` whose `Host` equals `x-vercel-deployment-url` passes; the route checks `CRON_SECRET` itself, so a forged header elsewhere reaches nothing else.

**Vercel.** One project. `src/index.ts` is the function (Fluid compute). `vercel.json` sets the framework (`hono`), the build command (`npm run build:vercel`: build `web/` into `public/`, then run `migrate` with the unpooled URL), `functions["src/index.ts"].includeFiles: "public/**"` so the built app is in the function's files, the region and the daily cron. Two production domains point at the project: one is `APP_ORIGIN`, the other `MCP_ORIGIN`. `scripts/deploy-vercel.sh` deploys a copy without `.git`, because the Hobby plan refuses a deployment whose Git author is not the Vercel account.

**Docker.** `deploy/Dockerfile` builds one image on `node:24-slim` (pinned by digest) in stages: production dependencies with `npm ci --ignore-scripts --omit=dev`, `web/` built into `public/`, and the runtime, which runs `node src/node.ts` as the `node` user with a health check on `/api/health` (sent with the app's host name). A separate `fake-google` stage holds `test/fake-google/` for the end-to-end test; it is not in the image that runs. No secret or `.env` file is in the build context (`.dockerignore`). `deploy/compose.yaml` adds `postgres:17` (pinned) with a named volume; the app's root file system is read-only, it has no capabilities, its port is published on `127.0.0.1` for a reverse proxy, the configuration comes from `deploy/.env`, and `VAULT_KEY_FILE` and `HISTORY_KEY_FILE` are Docker secrets. `src/node.ts` runs `migrate` and `syncProfiles` at start (unless `SKIP_MIGRATE=1`), the daily job a minute after start and then every 24 hours, sets the client's address as described under `TRUST_PROXY`, and on `SIGTERM` stops accepting connections and lets requests in flight finish (up to 55 s; Compose waits 60).

## Tests

- **Postgres** is real in every test that needs one. `scripts/test-db.sh` starts `postgres:17` in Docker on port 54329; each test file makes its own database and migrates it. Claims and limits are tested with real concurrent connections.
- **Fake Google** (`test/fake-google/`): an OAuth server (authorize, token with PKCE, refresh, an `id_token`) and a stateless 2026-07-28 MCP server with Google's `send_message` schema and confirmation flow, built from Google's guide. It records every request it gets, so a test can say "nothing reached the tool server". It has switches for: no confirmation, a second round, a changed tool definition, a `401` once, a `421` once, a `500`, a hang, a connection dropped after the send, a rejected `requestState`, malformed forms, answers with another id (or a doubled or inexact one), streamed answers that break off, run over or end in the middle of an event, tool lists that do the same after a first answer, paged tool lists, discovery that names other endpoints, refused, malformed and rotated refreshes; and it can hold refresh answers and the next tool list, so tests control the order of overlapping requests. Like Google, it accepts only the registered redirect URI and requires form elicitation.
- **MCP clients:** the SDK's own client talks to `/mcp/<profile>` over HTTP, in both protocol generations.
- **Passkeys:** a software authenticator (`nid-webauthn-emulator`) drives Better Auth's routes over HTTP.
- **Web:** Vitest and jsdom, as now.
- **Docker:** `scripts/e2e.sh` builds the image, starts `deploy/compose.yaml` with `deploy/compose.test.yaml` (the fake Google shares the app container's network, so the server reaches it on `127.0.0.1`), checks the pages, files and headers of the app host name, the agents' host name, `setup-link` in the container, and that the container runs as a user that is not root on a read-only file system, then removes everything. One send from request to result is to be added once the other pieces have landed.

### Guarantees and their tests

Carried over from `docs/trust.md` at `rust-v1`, restated for v2. Each needs at least one test with a name that says it. Rows of the old list that were about agentgateway, its config, the stdio bridge or the deploy script have no v2 equivalent.

| # | Guarantee | Where |
|---|---|---|
| 1 | A held call reaches the tool server only after the owner approves it, and its result is recorded. | test/flow |
| 2 | A denied call never reaches the tool server, and the agent gets the reason. | test/flow |
| 3 | A rule can allow, ask or deny; the most specific wins; ties go to the stricter; the default is ask. | core/rules |
| 4 | A request that cannot be read never creates a call: a batch, a repeated key at any depth (also with equal values), an unknown field, an unknown method, a body over the limit or one that stalls, an id that is not exact by its text, a `__proto__`, `constructor` or `prototype` key in the arguments. | test/mcp |
| 5 | Without a valid key nothing is read: no key, an unknown key, a disabled agent's key, a key of another profile at this address. | test/mcp |
| 6 | The agent's name on the card comes from its key, not from anything the agent sends. The key is never stored, logged or shown after creation. | test/mcp, test/api |
| 7 | An argument outside our schema (a draft id, a reply id, an HTML body, an attachment) is refused, and `reply` and `forward` do not exist. | test/mcp |
| 8 | A call that nobody decides expires, and a decision after its lifetime fails by the database clock. | core/calls |
| 9 | An approval is bound: it fails if the arguments, the connection, the account, the rule, the grant or the last tool definition tool-permit saw changed, and it cannot be used twice. Two approvals at once run the call once. | core/calls, test/flow |
| 10 | An approved call runs after the agent has gone, and `check_call` gives the result only to the agent that made the call. | test/flow |
| 11 | A crash or an unclear answer makes the call `unknown`, and nothing retries it. | execute, test/flow |
| 12 | Google's form is shown to the owner; only `ALLOW_ONCE` can be sent; a form we do not understand fails the call. | execute, test/flow |
| 13 | Every owner route refuses anyone without a session, and an agent key is not a session. A request that changes something without the app's `Origin` or without JSON is refused. | test/api |
| 14 | One profile's session cannot see or change another profile's calls, agents, connections, rules or subscriptions, and a push goes only to the call's profile. | test/api |
| 15 | Login: wrong origin and missing user verification fail; a setup token works once, and using one kills the profile's other tokens; no other sign-in route exists; no request creates a user. | test/login |
| 16 | A token goes only to its connection's origin, never across a redirect. Sealed secrets do not open under another connection's id. | execute |
| 17 | Only `execute` reads the vault key and the `secrets` table. | test/boundaries |
| 18 | An agent over its limits is refused, and other agents are not. | core/limits, test/mcp |
| 19 | Push text names the agent, the connection and the tool, never the arguments. | core/notify |
| 20 | The card shows every field that will be sent, marks look-alike and invisible characters, and text that looks like HTML stays text. | web |
| 21 | Logs never carry arguments, results, keys or tokens. | test/flow (captures the log) |
| 22 | With the database down or the config wrong, every call is refused. | test/mcp |
| 23 | An answer to Google's first form cannot confirm a second form. | core/calls, test/flow |
| 24 | An approval that waited for a lock until after the call expired fails. | core/calls |
| 25 | A sign-in with another Google account changes nothing: the next send still uses the first account's token, or none. | execute |
| 26 | A runner that stopped before it sent leaves the call `failed`; one that stopped after leaves it `unknown`; one that wakes after its lease sends nothing. | core/calls, execute |
| 27 | The tool server gets one `tools/call` per approval (two only after a `401`), counted at the fake Google. | execute |
| 28 | An agent is never told that a call was not stored unless that is certain: if the answer to the commit is lost (also when the connection is really lost during `COMMIT`, which does not end the process), it gets the id, and `check_call` settles it for the same agent key only. | test/mcp, core/db |
| 29 | A statement that waits for a lock (the budget's too), a connection that stops answering, or a body that stalls, does not keep a request open much longer than its hold; a timeout after the call exists does not say that it did not run. | test/mcp, core/db |
| 30 | An agent's `check_call` or hold changes no other agent's call. | core/calls, test/mcp |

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
| `jsonc-parser` | A JSON visitor, used to refuse repeated keys before `JSON.parse`. |
| `jose` | Verifies Google's `id_token`. |
| `canonicalize` | RFC 8785 canonical JSON, for hashes. |
| `web-push` | Push. |
| dev: `typescript`, `vitest`, `oxlint`, `nid-webauthn-emulator` | |

## Open points, settled in M0

- ~~Whether Claude Code and Codex follow the receipt and `check_call` pattern.~~ **They do** (2026-11-29, Claude Code 2.1.332 and Codex CLI 0.172.0, against `test/manual/local-stack.ts` with the fake Google). Each made one call, got the receipt after the 45 s hold, called `check_call` once and reported the result; neither sent the call again. A denial was reported with the owner's reason and not retried. A call whose agent was killed during the hold stayed `pending` and ran when the owner approved it. Claude Code speaks revision 2026-07-28 (`server/discover` first); Codex speaks the older protocol (`initialize`). The 45 s hold fits Codex's 60 s tool timeout.
- The real shape of Gmail's form for `send_message`, and how long a challenge lives. Open until a real Google account is connected.
- That the SDK's OAuth client works with Google's pre-registered client, sends our scope, and returns an `id_token`. Open until then too.
- ~~That Vercel serves `public/` next to the function and two domains reach one deployment.~~ Settled: two domains reach one deployment; the function serves `public/` itself (see "Hosting").
- Cold start, and what a 45 s hold costs on Neon.

## API connections (M2)

The scope was agreed on 2026-12-20; see "Second release" in the plan. This section is the design. Where it says nothing, the sections above hold: agent keys and `/mcp/<profile>`, strict parsing, the call's states and the claim, the hold with its receipt and `check_call`, the sealed vault, the client that sends a request once, the limits, push and the login.

### Who the agent is

Until now an agent was a coding agent on the owner's machine, working for the owner. group-agent answers a WhatsApp group. Whoever can write in the group can steer what it asks for, and so can any text it reads there: a forwarded message, a file, a page. Its own security notes say that only the prompt stops this. So:

- an allow rule is given to everyone in the group, not to the owner's own agent;
- what an allowed read returns goes to the group and to group-agent's model provider;
- a held call is still approved by the owner alone, on what the card shows.

### What is promised about credentials

- **The stored key reaches the service's own hosts and nothing else:** not the agent, not a log, not another host, not across a redirect. This is guarantee 16, with a key in place of a token.
- **An agent can still come to hold a credential of its own, if a call creates one:** a new token, an access key, a deploy key, an SSH key added to an account, a signed URL. tool-permit does not promise that this cannot happen. Each service ships with rules that deny the calls known to do it, and the owner can change them. The limit that holds is the scope of the stored key, which the owner sets where the key is made (`docs/keys.md`).
- **Some keys can take tool-permit over:** one that can deploy to the tool-permit deployment, read its database address or change the DNS of its host names. So can a login on an agent's machine that can deploy to it. tool-permit cannot see this. The guide to scoping keys says so, and the owner keeps such keys and logins away from agents.

### Facts this part rests on

Checked on 2026-12-20.

- **`re2js` 2.11.0** (released 2026-12-11) is a JavaScript port of RE2: no backtracking, no look-around, no back-references, time linear in the input. No dependencies, no install script. `RE2JS.compile(pattern, RE2JS.DOTALL).matcher(text).matches()` matches the whole text. Measured here: a 64 KiB text against an ordinary pattern takes about 8 ms; `(a+)+$` on 64 KiB takes 12 ms.
- **`@smithy/signature-v4` 5.7.6 with `@smithy/hash-node` 4.5.2** is AWS's own SigV4 signer (it brings `@smithy/core`, `@smithy/types` and `tslib`; none has an install script). It reproduces the signature of AWS's published test `get-vanilla-query-order-key-case`.
- **Vercel:** a token is sent as `Authorization: Bearer`. `POST /v3/user/tokens` returns a new token. A token is scoped to the account, a team or a project; there is no read-only scope.
- **GitHub:** a fine-grained token is sent as `Authorization: Bearer`; the API wants a `User-Agent`. Logs and archives are answered with a redirect to a signed URL.
- **Cloudflare:** an API token is sent as `Authorization: Bearer` to `https://api.cloudflare.com/client/v4/`.
- **AWS:** each request is signed with the access key (SigV4) for one service and one region, which the host name gives. Some services choose the operation by `Action` in the query or the form body, some by the `X-Amz-Target` header, some by method and path.

### Kinds

`src/core/catalogue.ts` gets four kinds. Each has one tool, `request`, and the card `request`.

| Kind | Hosts | Credential | Headers an agent may set |
|---|---|---|---|
| `github` | `api.github.com` | `Authorization: Bearer <token>` | `accept`, `content-type`, `x-github-api-version` |
| `vercel` | `api.vercel.com` | `Authorization: Bearer <token>` | `accept`, `content-type` |
| `cloudflare` | `api.cloudflare.com` | `Authorization: Bearer <token>` | `accept`, `content-type` |
| `aws` | `<service>.<region>.amazonaws.com`, and `<service>.amazonaws.com` for the services of a fixed list (`iam`, `sts`, `route53`, `cloudfront`, `organizations`), which sign for `us-east-1` | SigV4 with an access key id and its secret | `accept`, `content-type`, `x-amz-target` |

- **AWS hosts.** `<service>` is one label of `a-z`, `0-9` and `-`. `<region>` matches `(us|eu|ap|sa|ca|me|af|il|mx)-[a-z]+-[0-9]`. A host with more labels (a bucket's own host name, an API Gateway address, an instance's address) is refused, so a signature goes only to a service's own endpoint. So is a FIPS endpoint (`sts-fips`): it is a second name for a service, which the shipped rules do not name. The signing name is the service label, except for a short table of services whose names differ (`email` signs as `ses`). S3 is reached by path (`s3.<region>.amazonaws.com/<bucket>/<key>`). Its paths are signed escaped once, not twice as for the other services; the path on the wire is the normalised one. (Written from AWS's documentation and checked only against our own fake: open until the proof.)
- **`connections.url`** is the kind's origin (`https://api.github.com`); for `aws` it is `https://amazonaws.com`, a label only. The host a call goes to is in its arguments.
- **No tool server defines the tool,** so there is no tool list to fetch. When a key is stored, `connections.tools` is set to our own definition of `request` with its hash, and everything that reads the cached hash works as it does today. `refreshTools` on these kinds writes the same again (and records a tool change if a deployment changed our definition).
- **tool-permit sets** `authorization`, `user-agent: tool-permit`, `accept-encoding: identity`, `content-length`, and for AWS `x-amz-date` and `x-amz-content-sha256`. Node sets `Host` from the URL.

### The `request` tool

What an agent gives (a strict schema; an unknown field is refused):

| Field | |
|---|---|
| `method` | `GET`, `HEAD`, `POST`, `PUT`, `PATCH` or `DELETE`. |
| `host` | Needed for `aws`. For the other kinds it may be left out, and if given it must be the kind's host. |
| `path` | Starts with `/`. May carry the query after a `?`, if `query` is not given. |
| `query` | The query string without the `?`. |
| `headers` | An object of names from the kind's list. |
| `body` | Text. Not with `GET` or `HEAD`. Needs a `content-type`. |
| `json` | Any JSON value, in place of `body`. `content-type` becomes `application/json` unless one is given. |

`parse()` turns this into **the normalised request**: `{ method, host, path, query, headers, body }`, where `query` is text (empty for none), `headers` has lower-case names, and `body` is text or null. This one value is stored, hashed (so the binding hash covers all of it), shown on the card, matched by rules, and sent. `parse()` accepts its own output and returns it unchanged, because the claim reads the stored arguments through it again.

**Path.** At most 2048 characters. Only characters that a URL path may hold unescaped (letters, digits, `-._~!$&'()*+,;=:@`) and `%XX` escapes; anything else must come escaped. An escape of a letter, a digit, `-`, `.`, `_` or `~` is replaced by the character, and the other escapes get upper-case digits, so an escaped letter cannot hide a path from a pattern. (A character such as `!` or `@` and its escape stay two spellings; no shipped rule depends on one.) Refused: an empty segment (`//`), a `.` or `..` segment (after the replacement), `%2F`, `%5C`, an escape below `%20` or `%7F`, a backslash, a `#`. As a last check, Node's `URL` must read `https://<host><path>?<query>` back with the same host, path and query, and no user name; if it reads anything else, the request is refused.

**Query.** At most 4096 characters, of the path's characters plus `/` and `?`, with the same handling of escapes and no empty pair (`a&&b`, which a card could not show), except that `%2F` and the other escapes refused in a path are allowed here (an AWS ARN needs them). An apostrophe must come escaped, because Node's `URL` would rewrite it. The order of the pairs is kept. For `aws`, a name or a value may hold only letters, digits, `-._~` and escapes (so no `+`, whose meaning differs between readers), because the signer builds its own canonical form of the query from the pairs.

**Headers.** A name outside the kind's list is refused, also `authorization`, `cookie`, `host` and any `x-amz-*` but `x-amz-target`. A value is visible ASCII and spaces, at most 256 characters.

**Body.** At most 64 KiB as UTF-8. What is stored and sent depends on the content type:

- a JSON type (`application/json`, `application/*+json`, `application/x-amz-json-1.0`, `-1.1`): the text must read as strict JSON (no repeated key, as `src/core/strict-json.ts` reads it; a number beyond ±(2^53 − 1) is refused, because it would not survive the reading), and its canonical form (RFC 8785) is what is stored and sent. So a rule's pattern sees one spelling of each body: no `\u` escape of a plain letter, no second `query` key.
- `application/x-www-form-urlencoded`: normalised like a query.
- any other type is refused. Such a body would be stored as given, and a pattern could then be dodged with a spelling that the service still reads (an escaped letter in a form sent as `text/plain`).

### The key

The owner enters it in the app. `PUT /api/connections/:id/key` with `{ token, account? }`, or for `aws` `{ accessKeyId, secretAccessKey, account? }`; `account` is a label of at most 64 characters for the card, which the owner chooses. `decide` hands it to `Executor.setKey(profile, connectionId, key, account)` and keeps nothing.

- **Shape.** A token is 1 to 1024 visible ASCII characters without a space. An access key id is 16 to 128 of `A-Z` and `0-9`; a secret is 16 to 128 of `A-Za-z0-9/+=`. tool-permit does not try the key at the service: the first call shows whether it works.
- **Stored** in `secrets` with the kind `api_key`, sealed like the tokens (the associated data names the profile, the connection, the kind and the generation).
- **One transaction** (`src/execute/key.ts`): the profile's lock, the connection's row, `generation + 1`, `status = connected`, `account_sub = key:<generation>`, `account` = the label, `tools` = our definition, and the sealed key under the new generation. For these kinds `account_sub` therefore changes with each key: a call made under one key fails its recheck (`account`) once another key is stored. `forget` and deleting the connection work as for tokens.
- A key is refused for the kind `gmail` (`wrong_kind`), and a sign-in is refused for these kinds.

### Rules with patterns

`rules` gets two columns: `match` (jsonb or null) and `note` (text, at most 200 characters, for the owner).

- **`match`** is `{ method?, host?, path?, query?, headers?, body? }`, with at least one. Each is an RE2 pattern of at most 512 characters. A rule with `match` needs a connection of one of these kinds and the tool `request`; its agent may be null.
- **A rule matches a request** if each pattern it has matches the whole of its value in the normalised request, with `.` matching every character. `query` and `body` are the empty text when the request has none. `headers` is the request's headers as lines of `name: value` and a line feed each, sorted by name.
- **Resolution** (`src/core/rules.ts`), for a call of a `request` tool:
  1. The rules without `match` resolve as before. If they say deny, the answer is deny.
  2. Otherwise, if rules with `match` match the request: deny if one of them denies, else ask if one asks, else allow. Which agent a rule names does not rank them.
  3. Otherwise the answer of step 1; with no rule at all, ask.
- **Why this order.** A rule with patterns says more than one without, so it wins over an ask or an allow for the whole tool. A deny for the whole tool is the owner taking it away, and no pattern opens it again. Among patterns there is no "more specific", so the strictest wins; "deny all of these except that one" cannot be written, and the owner narrows the deny instead.
- **`tools/list`** has no request to match, so it hides `request` only when step 1 says deny.
- **The claim** resolves again with the stored request, and fails the call (`recheck:rule`) if the answer differs from the one at submit. It needs the request for this, so the claim checks the rule after the arguments, not fourth as the list above has it.
- **Patterns are compiled by `re2js`** (`src/core/patterns.ts`), when a rule is saved (a pattern it refuses is a 400) and, cached, when a call is checked. Node's own regular expressions are never used on a request with an owner's pattern.
- **Limits.** 200 rules in a profile, 50 with `match` on one connection.
- **The table.** One rule per combination holds only for rules without `match` (a partial unique index). `PUT /api/rules` with `match: null` sets the rule of a combination, as before; with a `match` it adds a rule. Its body names every field, `match` and `note` too (null for none), so a body that left `match` out cannot turn a narrow rule into one for every request. `PUT /api/rules/:id` changes a rule's action, `match` and `note`, but a rule cannot gain or lose its patterns this way (`match_added_or_removed`): an allow rule for a few requests would become one for all of them. Making a connection fails (`too_many_rules`) if its shipped rules would take the profile over the limit. The other new codes are `invalid_match` and `match_needs_request`.

### Rules that ship with a kind

Made with the connection, in the same transaction, for all agents, with the action deny and a note that says what each stops. They are ordinary rows: the owner sees them, and can change or delete them. The lists are in `src/core/catalogue.ts`; they name what is known to create or hand out a credential, and are not complete.

- **`github`:** adding an SSH, GPG or signing key to the account (`POST /user/keys`, `/user/gpg_keys`, `/user/ssh_signing_keys`); a deploy key (`POST /repos/<o>/<r>/keys`); a runner's registration or removal token or its just-in-time configuration (`POST .../actions/runners/registration-token`, `remove-token`, `generate-jitconfig`, for a repository, an organisation or an enterprise); an installation or scoped token (`POST /app/installations/<id>/access_tokens`, `POST /applications/<id>/token/scoped`).
- **`vercel`:** creating a token (`POST /v<n>/user/tokens`); reading environment variables, which hold the projects' secrets (`GET /v<n>/projects/<p>/env...`, `GET /v<n>/env...`).
- **`cloudflare`:** creating or rolling an API token (`POST .../user/tokens`, `POST .../accounts/<a>/tokens`, `PUT .../tokens/<t>/value`); an Access service token (`POST .../access/service_tokens`, and its `rotate`); a tunnel's token (`GET .../cfd_tunnel/<t>/token`).
- **`aws`:** on `iam`, the actions `CreateAccessKey`, `CreateLoginProfile`, `UpdateLoginProfile`, `CreateServiceSpecificCredential`, `ResetServiceSpecificCredential` and `UploadSSHPublicKey`; on `sts`, `AssumeRole*`, `GetSessionToken` and `GetFederationToken`; on `ec2`, `CreateKeyPair` and `GetPasswordData` (each as one rule for the query and one for the form body); on `secretsmanager`, `GetSecretValue` and `BatchGetSecretValue` (by `x-amz-target`).

### Running a call

`runCall` goes by the connection's kind. For these kinds (`src/execute/api.ts`):

1. The claim, as today. Its rechecks read the stored arguments through `parse()` and resolve the rule with them.
2. Read the key. It must be of the generation the claim read; else the call is `failed` (`no_key`, `generation_changed`).
3. Build the request from the normalised arguments. The host is checked against the kind once more. For `aws`, sign it. A failure here is `failed`: nothing was sent.
4. The dispatch mark, with the connection's generation and the tool's hash, then the check of the run's own clock, as today.
5. `sendOnce` (`src/execute/http.ts`), once. There is no second request: no retry after a `401`, no redirect, no next page.
6. Read the answer and finish.

**The answer.** The status line and headers come first; then the body is read until it ends, until 1 MiB, until 60 s after the request was sent, or until the run ends (110 s after its claim, inside the lease), whichever is first. A connection that is silent is not given up before that: `sendOnce`'s 30 s idle limit is off for these requests. The result is one text block:

```
HTTP <status>
<name>: <value>        for each header of a short list

<body>
[tool-permit: the answer was cut after <n> bytes: <size | time | broken>]
```

- **Headers passed on:** `content-type`, `link`, `etag`, `last-modified`, `retry-after`, the rate-limit headers, and the services' request ids (`PASSED_HEADERS` in `src/execute/api.ts`). Never `location`, `set-cookie` or `www-authenticate`. So a download that the service answers with a redirect is a `302` without its address: refused for now.
- **A body that is not UTF-8** is not shown; in its place is `[tool-permit: the body is not UTF-8 text and is not shown; it has <n> bytes]`. A body cut in the middle of a character is still text.
- **If the answer holds the stored key** (the token, or the AWS secret), in a header or the body, each occurrence is replaced by `[removed by tool-permit]`. If the body was cut, a beginning of the key at its end is removed too.
- `isError` is set for a status of 400 or more, so that an agent notices.

**Outcomes.**

| Outcome | When |
|---|---|
| `succeeded` | The service answered: any status from 200 to 599, whatever it says. The call was sent once and this is its answer. A body that was cut does not change this, because the status came first. |
| `failed` | Nothing was sent: a check before the request failed, the mark was refused, or the connection was never made (the list of error codes in `fetch.ts`, and only if the connection was not established). |
| `unknown` | The request was written and no status line came: a broken connection, a timeout, an answer that is not HTTP, a status outside 200 to 599, a `101` nobody asked for, or headers that Node refuses to read. |

The errors are `no_key`, `generation_changed`, `host_not_allowed`, `not_signed`, `not_dispatched` and `connect_failed` for `failed`, and `timeout`, `bad_response` and `connection_lost` for `unknown`.

The status is stored in `calls.http_status` (`migrations/0007_http_status.sql`), so the lists show it without opening a result, and after the result is no longer kept. The card and the history show the status of a `succeeded` call, so a `403` does not look like a success. An agent that reads a `500` must judge for itself whether the service did anything; tool-permit says only what it knows, that the request was sent once and this came back.

### The MCP endpoint

- **`tools/list`** shows `<connection>__request` for each granted, connected connection of these kinds, with our schema and a description that names the service and its host, says that tool-permit adds the credentials and that no `Authorization` may be sent, that a redirect is not followed, and that the answer is the status, some headers and up to 1 MiB of body. It says that, by the owner's rules, a call runs at once, is refused, or waits for the owner.
- **`tools/call`** is unchanged: validate before any lock, create under the locks, resolve the rule with the normalised request, then deny, run or hold.
- **The answers by status** are the same, with one change of words: for `unknown` on these kinds, "Ask the user to check at the service whether it happened."
- **Every answer that belongs to a call** (of any kind) carries `_meta["tool-permit/call"] = { id, status }`, so a program can tell a receipt from a final answer without reading prose: a status that is not final means a receipt. The answer "it is not certain whether this call was stored" carries the id and the status `uncertain`. An error answer to a tool's call without this field means that no call was stored. An error of `check_call` without it (the call could not be read, or there is no such call for this agent) says nothing about a call.

### The owner's API and the app

| Route | Does |
|---|---|
| `POST /api/connections` `{ kind, name }` | Also the four kinds. Makes the kind's shipped rules. |
| `PUT /api/connections/:id/key` | Stores the key (see "The key"). Answers with the connection. |
| `GET /api/rules`, `PUT /api/rules`, `PUT /api/rules/:id`, `DELETE /api/rules/:id` | Rules with `match` and `note`. |

`Connection` gets `auth` (`oauth` or `key`). `CallSummary.card` is `mail` or `request`, and for a `request` call it carries `request` (`method`, `host` and `path`: they are in the sealed arguments, so a list reads them only while the arguments are kept) and, once finished, `httpStatus`.

**The card** shows the agent, the connection and its account label, then the method, the host, the path, the query (one pair on a line, unescaped for reading, with the sent text beside it when they differ), the headers, and the body (a JSON body indented for reading). Look-alike and invisible characters are marked as on the mail card. After the run it shows the status and the answer.

**Connections** offers the four kinds, a form for the key (a password field; the key is never shown again), and each connection's rules: the shipped ones and the owner's, with a form to add or change one.

**Push** text is unchanged: the agent, the connection and the tool, never the request.

### Configuration and tests

- `TEST_API_BASE_URL`: where requests of these kinds go in tests, with the real host name in the `Host` header, so the fake sees the bytes a service would see. Accepted only on localhost, like `TEST_GOOGLE_BASE_URL`.
- **Fake API** (`test/fake-api/`): records every request (method, host, target, headers, body). Switches: a status, a slow or endless body, a body over the limit, a connection dropped before or after the status line, a redirect, an answer that echoes the `Authorization` header.
- **AWS signing** is tested against AWS's published test vector, and at the fake by signing the recorded request again with the test key.

### Guarantees

| # | Guarantee | Where |
|---|---|---|
| 31 | A stored key goes only to its kind's hosts, over https, and never to an agent, a log or the owner's API. An answer that holds it is passed on without it. | execute |
| 32 | One approval sends one request. A redirect, a `401` or a broken answer sends nothing more. | execute, test/flow |
| 33 | What is sent is the normalised request the card showed: method, host, path, query, headers and body, and nothing an agent sent besides. | execute, test/flow |
| 34 | A request that cannot be normalised creates no call: another host, a dot or empty segment, `%2F`, a backslash, a header off the list, an `Authorization`, a repeated key in a JSON body, a body over the limit. | core/catalogue, test/mcp |
| 35 | A rule's patterns match the whole of the normalised values. Among matching rules with patterns the strictest wins; a deny for the whole tool stands; with no match the plain rules decide, then ask. | core/rules |
| 36 | A pattern that `re2js` refuses is not saved, and a hostile text does not make matching slow. | core/patterns |
| 37 | Any HTTP answer ends the call as `succeeded` with its status shown; no status line after the request was written is `unknown`; a connection never made is `failed`. A cut body is given as cut. | execute |
| 38 | A call made under one key does not run under another, and a forgotten key sends nothing. | execute, test/flow |
| 39 | A new connection has its kind's shipped rules, and they deny what they name. | test/api, core/catalogue |
| 40 | An AWS request is signed for the service and the region its host names, as AWS's test vector expects; a host of another shape is refused. | execute |
| 41 | A rule changed between the approval and the run fails the call. | core/calls |

### New dependencies

| Package | For |
|---|---|
| `re2js` | Patterns in rules, matched in linear time. |
| `@smithy/signature-v4`, `@smithy/hash-node` | AWS's request signature. |

### Not in M2

- An answer's redirect followed, or its address passed on (GitHub's logs and archives).
- Bodies that are neither JSON nor a form (so no XML: S3 and Route 53 writes), uploads, bodies over 64 KiB.
- WebSockets and any connection on which the client sends more after the request.
- AWS hosts with more labels than service and region; other partitions.
- An order among rules with patterns ("all but this one").
- A matcher of its own for GraphQL: a rule sees the canonical JSON body.
- Trying a key at its service when it is entered.

### Open until the proof

- Whether each service accepts the normalised form in every case that matters (an escape rewritten, a JSON body in canonical order).
- The table of AWS signing names that differ from the host's label.
- What group-agent's models do with a receipt and with a cut answer.
