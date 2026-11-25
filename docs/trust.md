# Should you trust tool-permit?

This page is for someone who wants to decide without reading the code. It says what tool-permit defends against, how a message gets through it, which guarantees have a test behind them, what you have to trust anyway, and which limits were left as they are. The design is in [architecture.md](architecture.md), and the setup in [deploy.md](deploy.md).

## Scope

tool-permit defends against these:

- An agent, even a prompt-injected one with a valid key, getting a tool server to do anything the owner did not approve.
- Credentials (the owner token, the session cookie, tool credentials) leaking to agents or to third parties.

A compromised or malicious tool server is out of scope. It holds its own credentials and can use them directly, so no gate helps. tool-permit still must not hand a tool server a secret that is not its own.

## The two machines

Agents run on one machine, and everything that approves their calls runs on another. The agent machine holds only agent keys. The gateway host holds the owner token, the hashes of the agent keys, the credentials of the tool servers, and the history. The phone holds a session cookie.

```mermaid
flowchart LR
  subgraph AM["Agent machine"]
    A["Agents<br>(agent keys)"]
  end
  subgraph GH["Gateway host"]
    G["agentgateway<br>(key hashes, tool credentials)"]
    T["tool-permit<br>(owner token, history)"]
    S["Tool servers"]
  end
  P["Phone<br>(session cookie)"]
  A -- "MCP over HTTPS, with a key" --> G
  G -- "gRPC: gate and hook" --> T
  G --> S
  P -- "HTTPS on the tailnet" --> T
```

The agent machine can reach only agentgateway's port. With Tailscale tags that is a rule the admin console tests; without them it is a list of checks on the gateway host ([deploy.md, step 7](deploy.md#7-keep-the-agents-out-of-the-gateway-host)).

## The life of one message

Every HTTP request from an agent goes through the key check, then the gate. The gate reads the message strictly and asks the policy what to do: `allow` passes it, `ask` holds it until the owner decides, `deny` refuses it. A tool call, a resource read or a prompt request then also goes through the hook, which holds it with its full arguments, and records its result. The diagram shows a tool call that the owner approves twice: once at the gate, because it carries a header that tool-permit does not know, and once at the hook. A call without extras passes the gate without a card.

```mermaid
sequenceDiagram
  participant A as Agent
  participant G as agentgateway
  participant T as tool-permit
  participant O as Owner
  participant S as Tool server
  A->>G: tools/call, with the key
  G->>G: key check
  G->>T: gate: the whole request
  T->>O: card (only for an extra)
  O-->>T: approve
  T-->>G: OK
  G->>T: hook: the call
  T->>O: card
  O-->>T: approve
  T-->>G: pass
  G->>S: the call
  S-->>G: result
  G->>T: hook: the result
  G-->>A: result
```

A denial at either step gives the agent an error with the owner's reason and the words "Do not retry this call. Ask the user how to continue." If tool-permit is down or does not answer, agentgateway refuses the request.

## Where each credential lives

```mermaid
flowchart LR
  subgraph AM["Agent machine"]
    K["Agent key"]
  end
  subgraph GH["Gateway host"]
    H["Agent key hashes"]
    O["Owner token"]
    C["Tool credentials"]
    D["History (plaintext)"]
  end
  subgraph PH["Phone"]
    S["Session cookie"]
  end
```

| Credential | Lives on | Who can see it |
|---|---|---|
| Agent key | The agent machine, in the agent's config. The gateway host keeps only a SHA-256 hash in `agentgateway/config.yaml`, and the plaintext in `secrets.env`. | Every agent on that machine. agentgateway checks it and removes it, so the gate and the tool servers never get it; if an `authorization` header still reaches the gate, the gate drops it before it reads anything else. It is never stored or logged. |
| Owner token | `.env` and `secrets.env` in the deployment folder, and the environment of the tool-permit container. | Whoever can read the deployment folder or exec into the container. Agents never. |
| Session cookie | The browser profile of each device that signed in. `HttpOnly`, `Secure`, `SameSite=Strict`, a year long. | That browser. Every session is derived from the owner token, so rotating the token ends all of them. |
| Tool credentials | The tool server's own container (an env file of mode 600, or its own volume), or `tools.env` (mode 600) passed to agentgateway's environment; never `agentgateway/config.yaml`, which every user on the gateway host can read. See [deploy.md](deploy.md#tool-credentials). | The tool server, and agentgateway if it sends them. Whoever has root or Docker access on the gateway host. Agents see only tool names and results. |
| History | The SQLite database in the `data` volume: every request, decision and result, in plaintext. | Whoever can read the volume or a backup of it. |

## Guarantees, and what proves them

Each row names the test that checks it. The tests in `crates/tool-permit/tests/agentgateway.rs` run against the pinned agentgateway with a tool server that records every message it receives; the ones in `crates/e2e/tests/compose.rs` run against the docker compose stack. `tests/api.rs` tests the approval API, `tests/gateway_config.rs` the shipped gateway config, and `tests/deploy_script.rs` the script that creates a deployment. The web tests are in `web/test/`. The rest are unit tests next to the code.

| Guarantee | Test |
|---|---|
| A tool call reaches the tool server only after the owner approves it, and its result is recorded. | `an_approved_call_runs_and_its_result_is_recorded` (agentgateway and compose) |
| A denied tool call never reaches the tool server, and the agent gets the reason. | `a_denied_call_never_reaches_the_tool`, `a_denied_call_gives_the_agent_the_reason` (compose) |
| Every other message that the policy holds (`tasks/update`, a reply, a custom notification, and so on) waits, and reaches the tool server only after approval, or never after a denial. | `held_messages_wait_and_reach_the_tool_server_only_after_approval`, `a_denied_message_never_reaches_the_tool_server`, `a_held_task_update_waits_and_a_denial_gives_the_agent_the_reason` (compose) |
| The handshake and the lists pass without a card. | `the_handshake_and_lists_create_no_request` |
| A message that cannot be read never reaches the tool server: a batch, a repeated key, an extra top-level key, an unknown request method, a body over 2 MiB. | `messages_that_cannot_be_read_never_reach_the_tool_server`, `a_body_over_the_limit_never_reaches_the_tool_server`, `a_repeated_key_is_found_at_any_depth` |
| An unknown header and an unknown `_meta` key each make a card. A second `initialize` in a session is refused. | `an_unknown_header_and_meta_key_create_a_request_and_a_second_initialize_is_refused` |
| A tool call with an unknown header needs two approvals, and the tool server sees it only after the second. | `a_tool_call_with_an_unknown_header_needs_two_approvals` |
| With tool-permit down, or stopped mid-way, nothing reaches the tool server. | `with_tool_permit_down_nothing_reaches_the_tool_server`, `when_tool_permit_stops_nothing_more_reaches_the_tool_server`, `nothing_passes_while_tool_permit_is_stopped` (compose) |
| The shipped gateway config sends every request to the gate and every call to the hook, fails closed, caches no answers, and waits longer than the maximum wait. The end-to-end tests use its policies. | `the_shipped_config_sends_every_request_to_the_gate_and_fails_closed`, `the_tests_use_the_shipped_policies`, `the_shipped_timeouts_outlast_the_maximum_wait` |
| While the gateway config of the deployment lacks a policy of the shipped one, tool-permit refuses every message: a config without the hook block, without the gate block, without the removal of the headers that name the caller, with a hook that misses a method, that fails open, or that has a key twice. It follows the file without a restart, and the app says what is wrong. After every change of the file, and after it starts, it refuses for 5 more seconds, so a repaired file lets nothing through before the gateway has loaded it. | `a_config_without_the_hook_fails` and the other tests in `src/gateway_config.rs`; `the_gate_refuses_everything_while_the_gateway_config_fails_its_check`, `the_hook_refuses_every_call_while_the_gateway_config_fails_its_check`, `the_api_says_what_is_wrong_with_the_gateway_config`; `after_each_change_the_watch_waits_before_messages_pass`, `the_gate_refuses_everything_while_the_gateway_loads_a_changed_config`; `without_the_hook_block_a_tool_call_runs_unless_tool_permit_watches_the_config`, `a_repaired_config_lets_no_call_through_before_the_gateway_has_loaded_it` (agentgateway); `tool_permit_watches_the_gateway_config_and_it_passes`, `nothing_passes_while_the_gateway_config_lacks_the_hook_block` (compose); `a config that fails says that everything is refused, and each problem` (web, `test/gateway-config.test.tsx`) |
| The two messages in the deploy guide find a gateway that does not send messages to the gate, or calls to the hook. | `the_gate_check_in_the_deploy_guide_makes_a_card`, `the_hook_check_in_the_deploy_guide_makes_a_card` |
| A call that nobody decides is denied after the maximum wait. A decision after the maximum wait by the wall clock fails, even if the host slept. | `an_unanswered_call_expires`, `no_decision_expires_after_the_maximum_wait`, `a_decision_after_the_maximum_wait_by_the_wall_clock_fails` |
| When the agent disconnects, the held request is marked abandoned. An approval after that runs nothing. | `a_held_call_is_abandoned_when_the_agent_disconnects`, `a_held_message_is_abandoned_when_the_agent_disconnects` |
| An agent behind the stdio bridge (`scripts/stdio-bridge.py`) is held and refused as any other agent. When it cancels a call, or stops the bridge, the held request is marked abandoned. | `a_call_through_the_stdio_bridge_waits_and_returns_its_result`, `the_stdio_bridge_hands_each_refusal_to_the_agent`, `a_call_that_the_agent_cancels_through_the_stdio_bridge_is_abandoned`, `a_call_is_abandoned_when_the_agent_stops_the_stdio_bridge` |
| A message that the gateway would read differently from the gate never reaches the tool server: a request id that is not a string or a 64-bit integer, and the old `/sse` path. | `a_request_id_that_the_gateway_cannot_read_never_reaches_the_tool_server`, `the_old_sse_path_is_refused` |
| A tool call, resource read or prompt request whose params the gateway cannot read (a name that is a number, arguments that are a list, no params) never reaches the tool server. | `a_call_that_the_gateway_cannot_read_never_reaches_the_tool_server` |
| A call in a session ID that the agent made up is still held, and the card names the server that runs it. | `a_call_in_a_forged_session_is_held_and_names_the_server_that_runs_it` |
| agentgateway refuses a request without a valid agent key. | `an_unknown_api_key_never_reaches_tool_permit`, `a_wrong_agent_key_cannot_reach_the_tools` (compose) |
| The agent's name on the card comes from its key, not from anything the agent sends. | `the_agent_name_comes_from_its_api_key` |
| The agent's key is not on any card or row. agentgateway removes it after the key check, and the gate drops any `authorization` header that still arrives. | `the_api_key_is_dropped_before_the_headers_are_checked`, `the_api_key_is_never_stored` |
| Every route of the approval API except health, sign-in and sign-out needs the owner. No credentials, a wrong token or cookie, an agent key, or the session of another deployment get 401, and a refused decision changes nothing. | `every_owner_route_refuses_anyone_else`, `the_api_needs_the_owner`, `signing_in_sets_a_session_cookie`, `an_agent_key_cannot_use_the_approval_api` (compose) |
| Guesses of a one-time code on `/api/login` are capped at about four a second, from everyone together: anything there that is not the owner token takes one of four slots, and a wrong one keeps it for a second. The owner token is checked first and needs no slot, so wrong guesses cannot lock the owner out with it. It is not rate limited anywhere, also not as a `Bearer` token on the other routes, and relies on its length: `new-deployment.sh` makes 64 random hex characters (256 bits). tool-permit accepts any token of 16 characters or more, so make one that you set yourself random too. | `wrong_sign_ins_cannot_run_in_parallel`, `wrong_guesses_do_not_lock_the_owner_out` |
| The policy file can allow, hold or deny each kind of message, for all agents or for one. A file with a mistake stops tool-permit at startup. | `a_policy_file_changes_a_row_for_one_agent`, `a_policy_file_allows_asks_or_denies_each_hook_method_per_agent`, `a_policy_file_with_a_mistake_stops_startup`, `a_missing_policy_file_stops_startup` |
| The built-in rules are the ones in [deploy.md](deploy.md#the-method-policy). | `the_built_in_rules_match_the_design` |
| A message that a rule in the policy file allows is recorded as approved, with the rule; one that cannot be recorded is refused. Built-in chatter is not recorded. | `built_in_chatter_is_not_recorded_but_a_rule_that_allows_is`, `a_message_that_a_rule_allows_is_refused_when_it_cannot_be_recorded`, `a_policy_file_changes_a_row_for_one_agent` |
| The record of a message or call that a rule refuses is under 16 KiB, whatever the agent sends, and says how big a cut part was. The record of one that waits for you, or that a rule allows, is complete. | `refused_messages_are_recorded_short_whatever_makes_them_big`, `a_big_call_that_a_rule_denies_is_recorded_short`, `the_record_is_small_when_every_part_is_huge`, `the_cut_never_splits_a_character`, `a_big_message_that_waits_or_that_a_rule_allows_is_recorded_whole`, `a_big_call_that_waits_or_that_a_rule_allows_is_recorded_whole`, `a_flood_of_big_refused_messages_leaves_small_records` (agentgateway); `shortened params say how much was kept and how big they were` (web, `test/format.test.ts`) |
| A denial reaches an MCP client with the owner's reason. | `a_real_mcp_client_shows_the_reason_of_a_gate_denial` (with rmcp; Claude Code and Codex are not tested) |
| A call with a field that the hook does not know is refused, so the card shows everything the tool server would get. | `a_field_that_the_hook_does_not_know_is_refused`, `a_method_that_the_hook_does_not_model_is_refused` |
| The card shows each argument with its type and exact text, so `"false"` and `false` differ and a 64-bit integer is exact. | `a_string_and_the_value_it_spells_look_different_in_the_api`, `a_big_number_is_shown_exactly`, `numbers_in_arguments_are_read_exactly` |
| The card marks the characters that most often make two different arguments look the same. Characters that are invisible or reorder the text, tabs, spaces other than U+0020, spaces and line breaks at the edges, styled letters (fullwidth, mathematical), and look-alike letters (Cyrillic, Greek, Armenian, Cherokee) in a word with Latin letters or in an address show as code points such as `⟦U+0430⟧`, and the card says what the marks mean. Text cannot use the brackets of a mark, `⟦` and `⟧`, so it cannot copy a mark or the label of an empty name exactly. Some look-alikes are not marked; the limits below list them. | `values that differ never look the same`, `look-alike letters are shown in a word with Latin letters or in an address`, `text cannot imitate a marker or a label` (web, `test/format.test.ts`); `a card with a character shown as its code point says what the marks mean` (web, `test/card.test.tsx`) |
| The owner sees the tool server's question next to the agent's answer, where tool-permit saw the question. The question never changes the decision. | `the_tool_servers_question_is_kept_for_the_agents_answer` |
| An agent over its limits is refused, and other agents are not. | `an_agent_over_its_rate_limit_is_refused_and_others_are_not`, `an_agent_can_have_only_so_many_pending_requests`, `an_agent_over_its_budget_waits_for_more` |
| A cookie sent by an agent is shown as an unknown header, with its value hidden. | `a_cookie_is_an_unknown_header_and_its_value_is_not_stored` |
| Every kind of request shows on the card with all its fields; text that looks like HTML stays text; Approve and Deny act on their own card. | `web/test/card.test.tsx` |
| Push notifications name the agent, the tool or method and the server, never the arguments or a resource URI. | `every_kind_of_request_has_text_that_names_what_it_does`, `a_message_request_names_the_method_and_never_the_params`, `push_text_says_when_a_message_has_extras_but_never_shows_them` |
| The history file is readable by its owner only. | `the_database_is_readable_by_its_owner_only` |
| A new deployment's secrets are readable by the owner only, the gateway config has only hashes of the agent keys, and agent names are text. | `a_new_deployment_has_private_secrets_and_a_key_for_each_agent`, `bad_or_repeated_agent_names_and_an_existing_deployment_are_refused` |
| The headers that name the caller, which `tailscale serve` or a proxy adds (`tailscale-user-*`, `x-forwarded-*`), never reach a tool server, so an agent cannot claim to be someone else to a tool server that trusts them. | `identity_headers_from_an_agent_never_reach_the_tool_server` |
| Logs never carry tool arguments, only their size. | Checked by hand: `Action::summary` in `queue.rs`. |
| The agent machine cannot reach the approval app or SSH. | Not a test. [deploy.md, step 7](deploy.md#7-keep-the-agents-out-of-the-gateway-host) has the checks to run on each agent machine. |

## What you must trust

- **agentgateway**, pinned at v1.6.0 by digest in `deploy/compose.yaml`. It checks the keys, calls the gate and the hook, and forwards the message it held, as its own serialization of it ([architecture.md](architecture.md#life-of-a-call)). If it has a way to reach a tool server without calling the gate, tool-permit does not see it. The end-to-end tests check the pinned version, not the next one.
- **tool-permit** itself, and its dependencies. It decides on each message. A bug that answers OK by mistake lets a message through.
- **The gateway host.** Whoever has root on it has the owner token, the tool credentials and the history, and can edit the policy and the gateway config.
- **Tailscale**, for the HTTPS between the phone and the app, between the agents and the gateway, and for the boundary between the two machines when you use tags.

## Limits chosen not to fix

These are known, and left as they are. Each has a reason.

- **Sessions are not bound to keys.** An agent that knows another agent's MCP session ID can open its event stream (`:stream`) or close its session (`:close-session`), both of which are allowed by default. It cannot make calls as that agent: a call is labelled by the key that sent it. A session ID is base64 of a JSON object that names each tool server and that server's own session ID, so it is only as hard to guess as the tool servers' session IDs, and it can appear in agentgateway's logs on the gateway host. An agent can also make one up without an `initialize`; its calls are still held, and labelled by its key.
- **The check of the gateway config reads the file, not the gateway.** tool-permit refuses everything while `agentgateway/config.yaml` lacks a policy of the shipped config ([deploy.md](deploy.md#check-the-gateway-config)). Three things stay open. A gateway that could not read a new file, or did not notice that the file changed, keeps running an older one: tool-permit waits 5 seconds after a change, which is enough only for a gateway that loads the file as usual (it does so a quarter of a second after the last write). With both the gate block and the hook block gone, tool-permit gets no message that it could refuse, and only the notice in the app says so; with only the gate block gone, it refuses tool calls, and the other messages pass. And it checks `mcp.policies` only: another listener or route that the owner adds to the gateway is not checked. A deployment that does not set `TOOL_PERMIT_GATEWAY_CONFIG` has no check at all. The two messages in the deploy guide test what the gateway really does.
- **Backups and the SQLite history are plaintext.** They hold every argument and every result. Keep them where you keep `secrets.env`.
- **The gRPC port of the gate and the hook (7301) is unauthenticated on the compose network.** Anything on that network can answer as agentgateway. It is not published outside Docker.
- **The limits on new requests slow a flood but do not stop one.** Each agent can have about 50 pending requests (the check is not atomic, so simultaneous requests can pass it by a few), and a budget of 120 new requests that refills at 2 a second. A flood still means cards on your phone.
- **Known `_meta` keys and known headers carry free text to the tool server without a card.** The known `_meta` keys are `progressToken`, `traceparent`, `tracestate`, `baggage`, `io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientInfo`, `io.modelcontextprotocol/clientCapabilities`, and the bookkeeping keys of Claude Code (`claudecode/toolUseId`) and Codex (`callId`, `itemId`, `sessionId`, `threadId`, `windowId`, `x-codex-turn-metadata`). The known headers are the ones an MCP client, a proxy, `tailscale serve` or a browser sends, apart from the headers that name the caller, which the gateway removes; `KNOWN_META` and `KNOWN_HEADERS` in `crates/tool-permit/src/gate.rs` have the full lists. Allowed messages carry text too: the `reason` of `notifications/cancelled`, and `clientInfo` in `initialize`.
- **The history has only successful results.** agentgateway gives the hook the result of a call only when it is a success. A JSON-RPC error, from the tool server or from the gateway itself (an unknown tool, a timeout), goes to the agent with no record, and the history shows the call as approved with no result; the app says that this can mean an error. A result over 2 MiB (agentgateway's buffer limit, `maxBufferSize` in its frontend policies) fails at the gateway after the tool has run: the agent gets an error, and the history shows no result. The answers to the messages that the gate approves, such as `tasks/update` or a reply, are not recorded either.
- **Some look-alikes are not marked,** so two different values can still look the same on the card:
  - Letters that look alike within the Latin script itself, such as the dotless ı.
  - A character that Unicode treats as the same as another: the Kelvin sign (U+212A) for `K`, the Angstrom sign (U+212B) for `Å`, the Ohm sign (U+2126) for `Ω` outside a Latin word or an address, and `é` as one character or as `e` with a combining accent (U+0301).
  - Punctuation. Only letters and digits are checked, so U+2010 and U+2011 pass for `-`, U+2024 for `.`, U+2215 and U+2044 for `/`, U+037E for `;`, and U+A789 for `:`.
  - Letters of scripts other than Cyrillic, Greek, Armenian and Cherokee inside a Latin word or an address, such as Lisu, Coptic and Hebrew (`gססgle.com`).
  - A word written entirely in Cyrillic or Greek, unless it looks like an address.
  - A space next to a line break inside the text. Only the spaces at the start and the end of the whole text are marked.
  - Brackets that look like the app's own, such as `〚no name〛` (U+301A, U+301B) as an argument name, next to the real `⟦no name⟧` label.

  For an email address the risk is small: a convincing look-alike domain needs Cyrillic or Greek letters, and those are marked. It is larger for file names, paths and IDs, where one of these characters makes a different value that reads the same. Read names and addresses on the card with care.
- **The lists and `tasks/get` pass without a card.** `tools/list`, `resources/list`, `resources/templates/list` and `prompts/list` are allowed by default, so what they return reaches the agent with no card. If a tool server shows private data as resources, such as an email server that lists your messages, set `"resources/list" = "ask"`. `tasks/get` is allowed because clients poll it, and every task starts from a call the owner approved. Its result can hold the tool server's questions, which tool-permit remembers to show with the agent's answer.
- **Large held or allowed messages can fill the memory and the disk.** The limits count requests, not bytes. A request that waits for you, and one that a rule in `policy.toml` allows, is recorded whole, up to 2 MiB, so that you see everything you approve and the history shows everything that reached a tool server. An agent can have about 50 pending messages of that size, and the app loads every pending request in full on each change, so it slows down until they expire or you deny them. A request is no longer pending once it ends, also when the agent disconnects, so an agent can keep adding large ones to the history, and to the hour of finished requests in memory, as fast as its budget allows: each held one makes a card, and one that a rule allows makes none. Nothing runs without your approval or your rule.
- **Refused messages are small, but they add up.** A rule that refuses makes no card, and the record keeps at most the first 4 KiB of the contents and a little of every other part. At 2 refusals a second, one agent adds about 0.8 GiB of plain text a day to the history, at most about 2.7 GiB, and holds up to about 115 MiB of memory for the last hour. Nothing deletes old history.
- **The session cookie goes to every port of the app's hostname.** Browsers do not keep cookies apart by port, so any other web service on that hostname gets the cookie from your browser. The gateway shares it safely, because it refuses a request without an agent key before it forwards anything; serve nothing else there ([deploy.md](deploy.md#5-open-the-app-on-your-phone)).
- **A call with an unknown header or `_meta` key needs two approvals**, one at the gate and one at the hook. The gate holds the whole request; the hook sees only the call.
- **A repeated `initialize`, if you allow it, affects calls that are still waiting.** It is denied by default. If a rule in `policy.toml` sets `":repeat-initialize"` to `ask` or `allow`, approving one restarts the session's connection to the tool server, and calls waiting in that session run on the new connection. It only matters for a tool server that remembers something per connection. The card says so.
- **A repeated or badly encoded header can look different on the card.** agentgateway joins repeated values with commas and replaces invalid UTF-8 before the gate sees them, and it forwards only one of the repeated values. So a card that shows `a, b` may mean one header with that value, or two headers.
- **The history is written after the fact.** A request is saved asynchronously, and a disk failure or a crash can lose the last ones. It cannot make an old card approve a new request: request IDs jump by a million at each restart.
- **Integers above the 64-bit range, and decimals with more digits than a double holds, show as the nearest double** in the top-level arguments on the card. Integers that fit in 64 bits are exact.
- **The clients' built-in tools are not gated.** Only MCP calls through the gateway are. What Claude Code or Codex can do with the shell and the files of the agent machine, they can do without asking.
- **A compromised tool server is out of scope**, as above.
- **Multi-round tool calls may not complete for real clients.** When a tool server needs more input, it answers with `resultType: "input_required"` and its questions. In the end-to-end tests with a fake tool server, agentgateway 1.6.0 was seen to drop the `resultType` field from a `tools/call` result, and the tests check for the questions rather than for it. This is not verified against a real tool server, and no real client was seen to use the feature.

## Real clients

On 2026-11-09, Claude Code 2.1.316 and Codex 0.167.0 connected to a local stack on one machine, and each ran a tool call through it with one approval. Before that check, each client's bookkeeping `_meta` keys made a second card on every call; those keys are on the known list now. The headers and `_meta` keys the two clients send are the ones in `gate.rs`. A new client version can add one, and that shows as an extra card until it is added.
