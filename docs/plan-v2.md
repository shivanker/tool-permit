# tool-permit v2: plan

Agreed on 2026-11-29, after a two-round review by three models (Claude Fable, GPT Astra, Gemini Neon). The previous version, a Rust service behind agentgateway, is tagged `rust-v1`; its design is in `docs/architecture.md` and its guarantees in `docs/trust.md` at that tag.

The direction changed on 2026-12-20: the first real use is an assistant in a group chat that calls APIs with stored keys, not a mail from a coding agent. "Second release" says what was decided, and the milestones are in the new order. The rest of this document stands.

## Goal

The owner runs coding agents (Claude Code, Codex, others) on an isolated machine with no permission prompts. He wants those agents to use his personal accounts (Gmail, Calendar, later WhatsApp and similar), including sending. Every such action must be reviewable by him, on his phone, before it runs. The agents must never hold the credentials.

tool-permit v2 is "an open-source Arcade for one person or one household": a hosted gateway that holds the credentials, exposes tools to agents over MCP, and holds chosen calls until the owner approves. In this document "the owner" is the person a profile belongs to. Its reason to exist next to similar projects: it needs no always-on machine, it shows exactly what will leave a personal account, and it can still run an approved call after the agent has disconnected.

## Decisions

- A deployment serves a few people who trust each other, such as a household. Each person has a profile with their own agents, connections, rules, approvals and history. No organisations, roles, single sign-on or admin screens.
- People who do not fully trust each other use separate deployments. A deployment is free on Vercel and Neon, and it is the only real boundary: whoever runs a deployment can read every token in it.
- The owner's deployment runs on Vercel (Hobby) with Neon Postgres. Others self-host with Docker or follow the same Vercel steps.
- TypeScript on Node. The web framework is Hono.
- Security-sensitive code comes from maintained upstream libraries. We write no protocol, OAuth, session or cryptographic-primitive code. Our own code is small glue.
- The existing Vite React web app in `web/` stays. No Next.js.
- A token vault is required: an encrypted store in Postgres behind a small interface.
- One deployment for now. Splitting the part that reads the vault key into its own deployment is a later hardening option, so the code keeps a hard boundary between its modules from the start.
- A pending call's lifetime is a setting; the default is 20 minutes.
- Custom tools and arbitrary tool servers are wanted, and come in the last milestone. Ready-made tools come later. Changing or redacting results is parked.
- Same repo, clean break on `main`.

## First release: one thing done properly

The first release does one job: an agent asks to send an email from the owner's Gmail, and the owner reviews and approves it on his phone.

- Only Google's hosted Workspace MCP endpoints are allowed as tool servers.
- Only sending by value: `send_message` with explicit To, Cc, Bcc, subject and plain-text body. Calls that use a `draftId`, `replyToMessageId` or `replyThreadId`, and the `reply` and `forward` tools, are refused until cards can show their real content.
- The Google connection asks for the send-only scope.

## Second release: API keys for group-agent

Agreed on 2026-12-20. The first real user of tool-permit is [group-agent](https://github.com/shivanker/group-agent), an assistant in a WhatsApp group. It is to call the APIs of GitHub, Vercel, AWS and Cloudflare without holding their keys. The first release is built and tested against a fake Google; its proof against real Google waits until someone needs the Gmail send.

- **A new kind of connection: an API with a stored key.** tool-permit holds the key and adds it to each request: a bearer token for GitHub, Vercel and Cloudflare, a signature for AWS. The signing comes from AWS's own library.
- **One tool per connection, `request`:** a method, a path, a query, headers from a short list, and a body. The service fixes the hosts. The agent never names a host, and cannot send an `Authorization` header of its own.
- **Raw API calls, not the vendors' MCP servers.** All four vendors run an MCP server, and those cover most of each API. But a call to the AWS or the Cloudflare server is a script: a rule cannot tell what it will do, and one approval covers every request the script makes. With a raw call, a rule or an approval covers exactly one request. The vendors' servers come later, with "any remote MCP server" (M4).
- **One request, fixed before it is sent.** The whole request is stored, and shown if it is held, before anything leaves. After that tool-permit only reads: it sends nothing more, follows no redirect and fetches no next page. Each further request is a new call. The answer may be long or streamed. It is read up to a limit in time and size, and the agent is told when it was cut.
- **Rules by pattern.** A rule can match a request's method, path and body with a regular expression, and allow, ask or deny it. This is how the owner approves a class of calls ahead of time. The default stays ask.
- **Calls that hand out credentials are denied by rules that ship with each service:** creating a token, an access key or a deploy key, for example. They are ordinary rules, so the owner can change or delete them.
- **The owner scopes each key.** How far a stored key reaches is decided where the key is made, as for a key given to any other platform. A public guide in `docs/` says how to scope a key for each service, and which keys not to store: one that can deploy to the tool-permit deployment, or change the DNS of its host names.
- **Hosting stays on Vercel and Neon.** The Vercel key that is stored belongs to another account than the one that hosts tool-permit.
- **Namecheap waits.** Its API accepts calls only from listed IPv4 addresses, and Vercel has fixed outbound addresses only on paid plans. It will be reached through Namecheap's own MCP server (M4).
- **Not in this release:** WebSockets and other two-way connections, uploads and other bodies over the request limit, and Git itself (clone and push; commits can still be made through GitHub's API).

**In group-agent.** Its gate gets one operation that calls tool-permit, and holds an agent key in place of the GitHub token. Its answer loop gets one tool. A held call can outlast the 90 seconds that group-agent has for an answer, so it replies that the call waits for approval and posts the outcome later.

## Architecture

One TypeScript server, one static web app, one Postgres database.

- `/mcp/<profile>`: the MCP endpoint for one profile's agents. An agent key belongs to one profile; a request whose key and address disagree is refused. Tools only; every other method is refused. Built on the official MCP TypeScript SDK v2 with its Hono adapter. Served on its own host name, so browser cookies never travel with agent traffic.
- `/api/*`: JSON API for the web app. `/api/auth/*`: owner login. `/oauth/callback`: return from a provider's sign-in.
- Web app: the existing Vite React app as static files, with a strict content security policy.
- The server is three modules with a hard boundary: submit (agents), decide (owner), execute. Only execute reads the vault key.

**Tables**

Every table below except `profiles` carries a profile column, and every query filters by it.

- `profiles`: a short name and a display name. The list comes from a setting at deploy time.
- `agents`: name, hash of the agent key, disabled flag.
- `connections`: name, URL, kind of auth, status, cached tool list with a hash per tool definition.
- `secrets`: per connection, the encrypted refresh token, access token or client secret (AES-256-GCM from Node's `crypto`; key from an environment variable or file; the connection id bound in as associated data).
- `grants`: which connections each agent may see.
- `rules`: agent or `*`, connection or `*`, tool or `*`, action (allow, ask, deny). The most specific rule wins. The default is ask.
- `calls`: agent, connection, tool, exact arguments, the binding hash, status, decision, times, lease, and the result (encrypted, kept briefly).
- `push_subscriptions`, plus the login library's own tables.

## Flows

**Listing tools.** Check the agent key. Return the tools of the connections granted to that agent, named `<connection>__<tool>`. Tools whose rule is deny are hidden. For tools that can be held, do not advertise the tool server's output schema. When a tool server changes a tool's definition, record the old and new hash and show the owner.

**Calling a tool.**

1. Check the agent key, find the connection and tool, look up the rule.
2. Deny: return an error result. Allow: run it now.
3. Ask: store the call with its exact arguments. The approval is bound to a hash of the connection, the tool, the canonical arguments and the tool definition. Send a push.
4. Hold the request for at most 45 seconds, polling Postgres with backoff. No pub/sub.
5. Approved in time: run it and return the result. Denied: return an error.
6. Otherwise return a receipt: the call was submitted, has not run, and must not be retried, with an id for the built-in `check_call` tool. `check_call` answers only the agent that made the call.
7. MCP Tasks replaces the receipt later, once a maintained server-side implementation passes the same tests.

**Approving.** The push goes to the devices of the profile the call belongs to, and each person sees only their own queue and history. Open the web app, passkey session. The card shows the agent, the sending account, To, Cc, Bcc, subject, body, and the age of the request. Look-alike and invisible characters are marked, as in `rust-v1`.

**Google's own confirmation.** Our approval comes first, because a call to Google may run at once. If Google then answers with its confirmation form, the form (which carries Google's own readable preview) is shown on the same screen and the owner answers it. The gateway never selects Google's "always allow" choices, and never answers the form by itself.

**Late approval.** If the owner approves after the hold ended, the card says no agent is waiting and offers "Send now". A pending call expires after its lifetime (20 minutes by default), or earlier if Google's challenge expires.

**Running a call.** One transaction claims the row and rechecks: not expired, not cancelled, agent still enabled and granted, rule unchanged, same account and endpoint, same tool-definition hash, same arguments hash. A running row holds a short lease; a crash or an ambiguous answer turns it into `unknown`. Unknown calls are never retried automatically: the owner is told to check Sent, and the agent is told not to retry.

**Connecting Google.** Whoever runs the deployment creates one OAuth client in Google Cloud (marked for use by an AI agent, published as "In production" so sign-ins do not lapse after 7 days, with offline access) and sets its id and secret for the deployment. Each person then signs in to their own Google account through it. The SDK's OAuth client drives the flow; we supply storage and the callback.

## Security model

**Defends against**

- An agent with a valid key, even a prompt-injected one, doing anything the rules do not allow.
- Credentials reaching an agent.
- An approval being used for different arguments, a different tool definition, or twice.
- Failures turning into permission: any error denies. Request bodies are parsed strictly; duplicate keys and unknown fields are refused.
- An agent flooding the owner: per-agent caps on pending calls, bytes and request rate, enforced in Postgres.

**Trusts**

- The host (Vercel and Neon, or the Docker machine), which can read the tokens.
- Google's servers, with the Google token only. A token is bound to its connection's origin and never sent elsewhere, including across redirects.
- The owner's phone and passkey. The owner login is the most valuable target: whoever passes it can create agent keys and approve calls.
- The npm dependencies: pinned, install scripts reviewed, advisories tracked.
- The other people in the same deployment, and whoever runs it. The app keeps profiles apart: it gives nobody a way to act as another profile or to see its tokens. That is separation, not a guarantee. All profiles share one vault key, and a bug could show one person's data to another.

**Owner login.** Better Auth 1.7.16 or later, passkeys only. Everything else is off: no passwords, no email links, no social sign-in, no open sign-up. Each profile is enrolled through a one-time setup link, and enrolment for a profile closes once it has its passkeys. Fixed origin, user verification required, a backup passkey. Tests check origin and user-verification enforcement on every upgrade.

**Known gaps**

- Approved reads put private data on the agent machine.
- History holds personal data in the database: bodies are encrypted and kept briefly; the decision record is kept.
- One process serves the public endpoints and reads the vault key.
- Other routes on the agent machine (for example a Google connector on the agent's own account) bypass the gateway.
- WhatsApp needs an always-on bridge on another host, and unofficial clients risk a ban.

**For API connections** (second release)

- The agent is now anyone who can write in the group, and any text that group-agent reads there. An allow rule is given to all of them. A held call is still approved by the owner alone.
- The stored key does not reach the agent. An agent can still get a credential of its own if a call creates one, and a rule allows that call or the owner approves it. The rules that ship with each service deny the known ones. The limit that holds is the scope of the stored key, which the owner sets.
- What an allowed read returns goes to the group and to group-agent's model provider. Reading a secret from AWS, or the code of a private repository, is a read.
- tool-permit trusts each API's servers with that API's key only. A key goes to its service's hosts and nowhere else, never across a redirect.
- A stored key that can deploy to the tool-permit deployment, read its database address or change the DNS of its host names can take tool-permit over. So can a login on an agent's machine that can deploy to it. No rule prevents this: the owner keeps such keys and logins away from agents.

## Reads

Every read of personal data asks by default. The owner can set an allow rule for a specific tool. There are no time-limited grants in the first release, for reads or sends: a short grant lets an agent run a different query once the owner looks away.

## Hosting

- **Vercel:** one project, the server as one function, the web app in `public/`, Neon through the Vercel Marketplace, a daily job for pruning.
- **Docker:** one Node image plus Postgres in Compose. The same code and the same tests.
- **Free-tier limits:** nothing polls the database around the clock; holds are 45 seconds; exceeding a Hobby limit can pause the deployment, which refuses every call.

## Libraries

- MCP in both directions and OAuth to tool servers: `@modelcontextprotocol/server`, `@modelcontextprotocol/client` and `@modelcontextprotocol/hono` (v2).
- Web framework: Hono, with `@hono/node-server` in Docker.
- Owner login: Better Auth with the passkey plugin only.
- Encryption: Node's built-in `crypto`.
- Database: `pg` or Neon's serverless driver, with plain SQL migrations.
- Push: the `web-push` library. Input validation: Zod.

## Milestones

- **M0, proof.** On Vercel Hobby and Neon, with one profile, one send from a throwaway Gmail account through real Claude Code and real Codex. Exercise approve, deny, agent disconnect, late approval, Google's confirmation form, and collecting the result with `check_call`. Measure cold start and polling cost.
- **M1, safe Gmail sending.** The encrypted vault and token refresh, send by value only, the locked-down passkey login, readable mail cards, push, the claim and recovery logic, expiry, limits, strict parsing, Docker Compose, the Vercel and Google setup guides, and a test for each guarantee carried over from `docs/trust.md`. Profiles are in the schema from the first migration; M1 adds the setup link for a second profile and tests that calls, pushes and history stay with their profile. After M1 the owners connect their real accounts for sending.
- **M2, API keys for group-agent.** API connections for GitHub, Vercel, AWS and Cloudflare with stored keys; the `request` tool with fixed hosts; rules by pattern, and the rules that ship with each service; a card that shows a request; long answers up to a limit; the guide to scoping keys; and group-agent's side (the gate's operation, the tool, the reply for a call that waits). GitHub comes first, because group-agent already reads GitHub through its own gate. Proof: in a test group, group-agent makes an allowed read and an approved write on each service, on Vercel and Neon, and holds no key. The new trust document is written after that proof.
- **M3, reads and Calendar.** Gmail reads and Calendar tools with purpose-built cards, history encryption and pruning.
- **M4, expansion.** Any remote MCP server by URL (with a guard against private addresses), which also brings Namecheap and the vendors' own servers; the custom-tool template; previews for replies, forwards and drafts; the optional deployment split; MCP Tasks.

M0 and M1 are built and tested against a fake Google (2026-11-29). Their checks against a real Google account are open, and wait until the Gmail send is needed. Until 2026-12-20, M3 and M4 were named M2 and M3. M2 is built and deployed to the test deployment (2026-12-20); its proof with real keys and group-agent is open.

**Later:** tools from an OpenAPI file, a passkey confirmation on each approval, vault keys that the server does not keep (each profile's tokens encrypted under a key derived from that person's passkey and supplied at approval time), result redaction, a 1Password store, a WhatsApp bridge.

## To verify in M0

- That Claude Code and Codex follow the receipt and `check_call` pattern without retrying or giving up.
- The exact shape of Google's confirmation form for `send_message`, and how long its challenge stays valid.
- That the SDK's OAuth client works with a pre-registered Google client and offline access.
- How one Vercel project routes static files next to the server, and two host names to one deployment.

## To verify in M2

- That a regular-expression library exists that matches in time linear in the input and has no install script. Node's own can be made slow by a crafted request.
- That AWS's signing library signs a request built from the `request` tool's inputs alone, with the service and the region taken from the host.
- That each service's key can be scoped as the guide will say: a fine-grained token on GitHub, a team or project token on Vercel, a policy on an IAM user on AWS, an API token on Cloudflare.
- How long and how large an answer may be on Vercel (a request may run for 300 seconds) and in Neon (a result is kept for 24 hours).
- What group-agent's models do with a receipt, and with an answer that was cut.

## What only the owner can do

- Create the scoped keys for GitHub, Vercel, AWS and Cloudflare. They are entered through a private input, never in chat.
- Create the Google Cloud project and OAuth client, and provide a throwaway Google account for M0.
- Enrol his passkey and allow notifications on his phone. The second person does the same for their profile.
- Confirm before anything holds his real credentials.
- Change anything on the host that runs the `rust-v1` deployment. Agents never touch that host.

## How the work is run

- One orchestrating session details the design, splits the work, reviews it and integrates it on `main` in small commits.
- Implementation is delegated to parallel Claude Opus 5.5 sessions (high effort, fast mode), each in its own worktree.
- The more complex parts get an independent review by GPT-6.2 Astra (high effort, fast mode) before they are integrated: the call state machine and claim logic, the vault and OAuth handling, the MCP endpoint's authentication and dispatch, and the login lockdown.
- CI must not publish a new image over `ghcr.io/shivanker/tool-permit:main` or `:latest`: the running `rust-v1` deployment pulls that tag.

## References

- MCP revision 2026-07-28: https://modelcontextprotocol.io/specification/2026-07-28/changelog
- MCP TypeScript SDK v2: https://github.com/modelcontextprotocol/typescript-sdk and https://ts.sdk.modelcontextprotocol.io/v2/
- SDK OAuth client: https://ts.sdk.modelcontextprotocol.io/v2/clients/oauth.html
- Serving with Hono: https://ts.sdk.modelcontextprotocol.io/v2/serving/hono
- Google Workspace MCP servers, setup: https://developers.google.com/workspace/guides/configure-mcp-servers
- Gmail MCP tools: https://developers.google.com/workspace/gmail/api/reference/mcp
- Gmail `send_message`: https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/send_message
- Google's confirmation forms: https://developers.google.com/workspace/guides/mcp-elicitation
- Better Auth passkeys: https://better-auth.com/docs/plugins/passkey
- Better Auth with Hono: https://www.better-auth.com/docs/integrations/hono
- Better Auth advisories: https://github.com/better-auth/better-auth/security/advisories
- Hono on Vercel: https://vercel.com/docs/frameworks/backend/hono
- Vercel function limits: https://vercel.com/docs/functions/limitations
- Vercel Hobby plan: https://vercel.com/docs/plans/hobby
- Neon plans and pooling: https://neon.com/docs/introduction/plans and https://neon.com/docs/connect/connection-pooling
- Claude Code and MCP (timeouts, Tasks): https://code.claude.com/docs/en/mcp
- Codex and MCP (timeouts): https://developers.openai.com/codex/mcp
- A paper on binding approvals to effects: https://arxiv.org/abs/2610.21063
- GitHub, what each permission of a fine-grained token opens: https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens
- Vercel access tokens and their scopes: https://vercel.com/docs/accounts/access-tokens
- Vercel fixed outbound addresses: https://vercel.com/docs/networking/static-ips
- Cloudflare API tokens and their permissions: https://developers.cloudflare.com/fundamentals/api/get-started/create-token/ and https://developers.cloudflare.com/fundamentals/api/reference/permissions/
- AWS request signing: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv.html
- The vendors' MCP servers: https://github.com/github/github-mcp-server, https://vercel.com/docs/agent-resources/vercel-mcp/tools, https://docs.aws.amazon.com/agent-toolkit/latest/userguide/understanding-mcp-server-tools.html, https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/ and https://www.namecheap.com/support/knowledgebase/article.aspx/10824/34/namecheap-mcp
