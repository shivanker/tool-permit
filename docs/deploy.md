# Deploy tool-permit

This guide sets up tool-permit from a fresh checkout. At the end, each tool call of your agents waits for your approval, and your phone gets a notification for it.

## What runs where

Use two machines, so that the agents cannot reach what approves their calls:

- **The gateway host** runs the docker compose stack: tool-permit, agentgateway and `demo-mail`, a demo mailbox with fake email. It keeps the owner token, the request history, and the credentials of your tool servers. Run no agents on it.
- **Agent machines**, one or more, run your agents (Claude Code, Codex). They keep only agent keys. Each agent connects to agentgateway on the gateway host over your [tailnet](https://tailscale.com/kb/1136/tailnet), with its own key.
- **Your phone** opens the approval app over HTTPS on your tailnet.

An agent that can read the owner token can approve its own calls, and an agent that has a tool's credentials can use the tool without asking. Steps 1 to 5 happen on the gateway host, step 6 on the gateway host and each agent machine, and step 7 closes the paths from the agent machines to the gateway host.

To try tool-permit out, one machine is enough: run the agents on the gateway host, connect them to `http://127.0.0.1:3917/mcp`, and skip step 7.

## 1. Prepare the gateway host

You need:

- Docker, with Docker Compose 2.17 or later (`docker compose version`).
- git and openssl.
- [Tailscale](https://tailscale.com/download), with MagicDNS and HTTPS certificates turned on for the tailnet (admin console, DNS page). Browsers show push notifications only for HTTPS sites, so the phone needs HTTPS.

Get the code. While the repo is private, you need access to it on GitHub:

```sh
git clone https://github.com/shivanker/tool-permit.git ~/tool-permit
cd ~/tool-permit
```

## 2. Get the image

After each push to `main`, CI runs all the tests, then tests the docker compose stack with the new image, and only then publishes it as `ghcr.io/shivanker/tool-permit:main`, for linux/amd64 only. Choose one:

- **Pull it.** While the repo is private, the image is private too. Log in with a GitHub [personal access token (classic)](https://github.com/settings/tokens) that has the `read:packages` scope. `docker compose up` then pulls the image.

  ```sh
  echo "<token>" | docker login ghcr.io -u <github-user> --password-stdin
  ```

- **Build it** from the checkout. Do this on an arm64 host, such as a Raspberry Pi or a Mac with Apple silicon. The build takes several minutes.

  ```sh
  docker build -t ghcr.io/shivanker/tool-permit:main ~/tool-permit
  ```

## 3. Create the deployment

Name each agent. The name shows in the app and in each notification, for example "claude-code wants to use send_email".

```sh
scripts/new-deployment.sh ~/tool-permit-deploy claude-code codex
```

With agents on more than one machine, give each machine its own keys, and put the machine in the agent name, for example `builder-vm-claude builder-vm-codex research-box-codex`. Then the app shows which machine asked, an agent cannot use the keys of another machine, and you can remove one machine's keys alone. To add a machine later, see [Add or remove an agent](#add-or-remove-an-agent).

Run agents only on machines that you do not sign in to yourself. Step 7 keeps the agent machines off the approval app, and that does not work for a laptop that you also use to approve calls.

The script creates the folder with:

- `compose.yaml`: a copy of `deploy/compose.yaml`.
- `policy.toml`: a copy of `deploy/policy.toml`, the [method policy](#the-method-policy). It starts with no rules, so the built-in rules apply.
- `.env`: the owner token, for docker compose.
- `agentgateway/config.yaml`: the gateway config, with a SHA-256 hash of each agent key.
- `secrets.env`: the owner token (`TOOL_PERMIT_OWNER_TOKEN`) and the agent keys (`AGENT_KEY_CLAUDE_CODE`, `AGENT_KEY_CODEX`). Keep this file private.

To change a default, set it when you run the script; the script writes it to `.env`, which you can also edit later:

| Variable | Default | What it sets |
| --- | --- | --- |
| `TOOL_PERMIT_HTTP_PORT` | `7300` | The port of the approval app, on 127.0.0.1. |
| `TOOL_PERMIT_GATEWAY_PORT` | `3917` | The port of agentgateway, on 127.0.0.1. |
| `TOOL_PERMIT_IMAGE` | `ghcr.io/shivanker/tool-permit:main` | The tool-permit image. |
| `TOOL_PERMIT_MAX_WAIT` | `12h` | How long a call waits for you. After this time, tool-permit denies it. To raise it, also raise `sessionTtl` and `requestTimeout` in `agentgateway/config.yaml`, and the agent timeouts in step 6. |

## 4. Start it

```sh
cd ~/tool-permit-deploy
docker compose up -d
docker compose ps                         # tool-permit, agentgateway and demo-mail are up
curl -s http://127.0.0.1:7300/api/health  # prints "ok"
```

The services start again after a reboot, if Docker starts at boot. To read the logs: `docker compose logs -f tool-permit`.

## 5. Open the app on your phone

On the gateway host, serve the app with HTTPS on your tailnet. Any free port works. Run it with `sudo` unless your user is the Tailscale operator.

```sh
tailscale serve --bg --https=8445 7300
tailscale serve status   # shows the URL: https://<host>.<tailnet>.ts.net:8445
```

Serve nothing else on this hostname, apart from the gateway in step 6. Browsers do not keep cookies apart by port, so every web service on `<host>.<tailnet>.ts.net` gets the app's session cookie from your browser, and the cookie works for a year. The gateway is safe to share it: it refuses a request without an agent key before it forwards anything.

On the phone, with Tailscale on:

1. **Open the app.** On iPhone, open the URL in Safari, tap Share, then **Add to Home Screen**, and open tool-permit from the Home Screen. iOS sends notifications only to web apps on the Home Screen, and the Home Screen app has its own sign-in. On Android, open the URL in Chrome.
2. **Sign in.** Instead of typing the long owner token, get a one-time code on the gateway host. A code works once, for 10 minutes. A device that is signed in can also show a code: **Sign in another device**, at the bottom of the app.

   ```sh
   docker compose exec tool-permit tool-permit sign-in-code
   ```

3. **Turn on notifications.** Tap **Turn on notifications** and allow them. Then tap **Send a test**, at the bottom of the app.

On your computer, open the same URL. After step 7, agent machines cannot open it.

## 6. Connect your agents

On the gateway host, serve the gateway with HTTPS on your tailnet. Do not use `tailscale funnel`: it publishes the port on the internet.

```sh
tailscale serve --bg --https=3918 3917
```

Agents then use `https://<host>.<tailnet>.ts.net:3918/mcp`. The gateway refuses a request without a valid agent key (HTTP 401).

On each agent machine, get the code too, and connect each agent on it:

```sh
git clone https://github.com/shivanker/tool-permit.git ~/tool-permit
cd ~/tool-permit
scripts/connect-agent.sh claude https://<host>.<tailnet>.ts.net:3918/mcp
scripts/connect-agent.sh codex https://<host>.<tailnet>.ts.net:3918/mcp
```

The script asks for the agent's key, from `secrets.env` on the gateway host: `AGENT_KEY_` and the agent's name, such as `AGENT_KEY_CLAUDE_CODE`. Use the keys made for this machine. Show the key in a terminal on the gateway host, and paste it into the prompt; the prompt hides it and keeps it out of your shell history. The script checks the key with the gateway, then adds the MCP server `tool-permit` to Claude Code (for all projects of your user) or to `~/.codex/config.toml`. A call can wait for you for 12 hours (`TOOL_PERMIT_MAX_WAIT`), so the script gives the agent a tool timeout of 12 hours and 5 minutes; with a shorter timeout, the agent gives up first.

To connect by hand instead:

- **Claude Code** (`timeout` is in milliseconds):

  ```sh
  claude mcp add-json --scope user tool-permit '{
    "type": "http",
    "url": "https://<host>.<tailnet>.ts.net:3918/mcp",
    "headers": { "Authorization": "Bearer <AGENT_KEY_CLAUDE_CODE>" },
    "timeout": 43500000
  }'
  ```

- **Codex**, in `~/.codex/config.toml`:

  ```toml
  [mcp_servers.tool-permit]
  url = "https://<host>.<tailnet>.ts.net:3918/mcp"
  http_headers = { Authorization = "Bearer <AGENT_KEY_CODEX>" }
  tool_timeout_sec = 43500
  ```

**An agent that stops waiting early.** While a call waits for you, the gateway sends the agent nothing, not even the response headers. Some agents stop after a short time without headers, whatever tool timeout you give them. Antigravity stops after 60 seconds, with `http2: timeout awaiting response headers`. Connect such an agent through `scripts/stdio-bridge.py`. The agent starts the script as a local MCP server, and the script holds the connection to the gateway for as long as the call waits. When the agent cancels the call or stops, the script closes the connection, and the request shows as abandoned in the app. The script needs Python 3.8 or later, and it gets the key from the environment.

- **Antigravity**, in `~/.gemini/config/mcp_config.json` (an Antigravity that another app bundles keeps this file in a folder of that app). The file holds the key, so run `chmod 600` on it:

  ```json
  {
    "mcpServers": {
      "tool-permit": {
        "command": "python3",
        "args": ["<path to tool-permit>/scripts/stdio-bridge.py", "https://<host>.<tailnet>.ts.net:3918/mcp"],
        "env": { "TOOL_PERMIT_KEY": "<AGENT_KEY_ANTIGRAVITY>" },
        "timeoutSeconds": 43500
      }
    }
  }
  ```

**Check it.** `claude mcp list` shows `tool-permit: ... - ✔ Connected`. Start a new agent session and ask: "Search the demo mailbox for invoice." The call shows in the app, and your phone gets a notification. Approve it, and the agent gets 2 emails.

## 7. Keep the agents out of the gateway host

Agents run with your user's rights on their machine, so whatever an agent machine can read or reach, its agents can too. Check each point for each agent machine:

- **The agent machine has only its own agent keys.** The owner token, sign-in codes, `secrets.env` and the tool credentials stay on the gateway host. Do not paste them into an agent's chat, and do not run `new-deployment.sh` on the agent machine. Each agent can read the keys of the other agents on its machine, so the agent name in the app says which key was used, not which agent on that machine asked.
- **The agent machine cannot log in to the gateway host.** It has no SSH key or Tailscale SSH access for the gateway host, and no Docker context for it (`docker context ls`).
- **The agent machine reaches only the gateway port.** With the default tailnet policy, each device reaches each port of the others, including the approval app (8445) and SSH (22) on the gateway host. Tag the machines in the [admin console](https://login.tailscale.com/admin/machines) (the menu of each machine, then **Edit tags**), and grant the agent machines only port 3918 of the gateway host. For example, in the [tailnet policy file](https://login.tailscale.com/admin/acls/file):

  ```jsonc
  {
    "tagOwners": {
      "tag:agents": ["autogroup:admin"],
      "tag:tool-permit": ["autogroup:admin"],
    },
    "grants": [
      // Your own devices (phone, laptop) reach all devices.
      { "src": ["autogroup:member"], "dst": ["*"], "ip": ["*"] },
      // Agent machines reach only the gateway on the gateway host.
      { "src": ["tag:agents"], "dst": ["tag:tool-permit"], "ip": ["tcp:3918"] },
    ],
    // The admin console refuses a policy whose tests fail.
    "tests": [
      {
        "src": "tag:agents",
        "accept": ["tag:tool-permit:3918"],
        "deny": ["tag:tool-permit:8445", "tag:tool-permit:22"],
      },
    ],
  }
  ```

  Grants only allow traffic, so remove the rule of the default policy that allows everything (its `src` and `dst` are both `*`), and keep the rules that your other devices need. Tag each new agent machine `tag:agents` too. A tagged device has no user, so `autogroup:member` does not include the agent machines. `autogroup:member` does include every user of the tailnet, also the ones you invited, and their devices reach the approval app and SSH. Keep the tailnet to yourself, or narrow that rule to your own user.
- **Tools go through the gateway.** tool-permit holds only the calls that go through the gateway. If an agent machine has its own access to a service (an API token, a CLI that is signed in), the agents can use the service without asking you.

To check, run this on each agent machine:

```sh
host=<host>.<tailnet>.ts.net
curl -s -m 5 -o /dev/null -w '%{http_code}\n' -X POST https://$host:3918/mcp  # 401: the gateway wants a key
curl -s -m 5 -o /dev/null -w '%{http_code}\n' https://$host:8445/api/health    # 000: the app is blocked
ssh -o ConnectTimeout=5 $host true                                            # times out: SSH is blocked
```

### Without tags

Tags are what keeps the agent machines off the approval sign-in page. If you do not tag them, every device on the tailnet reaches the app, and an agent that finds a credential for it can approve its own calls. tool-permit itself only listens on 127.0.0.1 of the gateway host and on the ports that `tailscale serve` publishes, and the tailnet policy says nothing about traffic on your LAN. So without tags, these checks on the gateway host are what keep the boundary. Repeat them after each change to the host.

- **SSH takes keys only, and no key from an agent machine.** Set `PasswordAuthentication no` in `sshd_config`, and check that `~/.ssh/authorized_keys` of each user has no key that an agent machine holds. If you use Tailscale SSH, check that its rules do not let the agent machines in.
- **Audit what listens beyond localhost.** `ss -tlnp` (or `netstat -an` on macOS) lists the listening ports. For each one that is not bound to 127.0.0.1, make sure the service wants a credential that no agent machine has. The compose stack publishes only 7300 (the app) and 3917 (the gateway) on 127.0.0.1; `tailscale serve` adds the two HTTPS ports.
- **Never sign in to the approval app on an agent machine**, and keep no browser profile with its cookie there. The cookie lasts a year, and an agent can read the files of a browser profile.

Even with these checks, a tagged tailnet is the better setup: it makes the boundary a rule that the admin console tests, not a list that you re-check.

## Add or remove an agent

agentgateway reloads its config when the file changes. In the deployment folder, create a key and print its hash (on macOS, use `shasum -a 256` instead of `sha256sum`):

```sh
key="tp_$(openssl rand -hex 32)"
echo "AGENT_KEY_RESEARCH_BOX_CODEX=$key" >> secrets.env
printf '%s' "$key" | sha256sum
```

Then add the hash under `keys:` in `agentgateway/config.yaml`:

```yaml
      - keyHash: sha256:<the hash>
        metadata:
          agent: "research-box-codex"
```

Keep the quotes around the name. Without them, YAML reads a name such as `123` or `true` as a number or a boolean, and the card then says "unknown agent".

To remove an agent, delete its entry. If a change does not take effect, run `docker compose restart agentgateway`. Then connect the agent on its machine, as in step 6. For a new agent machine, also do step 7 for it.

## Lost device, leaked key

If a phone or a computer that was signed in to the app is lost, rotate the owner token. That is the only way to end its session: the session cookie lasts a year, and **Sign out** in the app clears the cookie of that browser only. Every session comes from the token, so a new token signs every device out. In the deployment folder, put a new token in `.env` and `secrets.env`, then run `docker compose up -d`, which restarts tool-permit with it. Sign in again on your devices with a sign-in code, as in step 5. These commands do it, on Linux and on macOS:

```sh
TOKEN=$(openssl rand -hex 32)
for file in .env secrets.env; do
  sed -i.bak "s/^TOOL_PERMIT_OWNER_TOKEN=.*/TOOL_PERMIT_OWNER_TOKEN=$TOKEN/" "$file"
done
rm .env.bak secrets.env.bak
unset TOKEN
docker compose up -d
```

If an agent machine is lost or compromised, or an agent key shows up where it should not, replace every key that the machine ever held, as in [Add or remove an agent](#add-or-remove-an-agent): make a new key, put its hash in `agentgateway/config.yaml` in place of the old one, update `secrets.env`, and run `scripts/connect-agent.sh` again on the machine. The old key stops working when the gateway reloads the config. An agent machine should hold nothing else of this deployment; if it ever held the owner token or a sign-in code, rotate the token too.

## Add tool servers

Agents see only the tools behind the gateway. Add each MCP server as an entry under `targets` in `agentgateway/config.yaml`, like `demo-mail`, then [check the gateway config](#check-the-gateway-config). agentgateway runs in Docker, so `127.0.0.1` in its config is the container, not the host. With more than one target, agentgateway puts the target name in front of each tool name. For servers that run as a command, see the [agentgateway docs](https://agentgateway.dev/docs/).

**Choosing an email server.** Check which MCP methods it answers. If it shows messages as MCP resources, `resources/list` gives an agent the list of your messages with no card, because the built-in rules allow the lists. Then set `"resources/list" = "ask"` in `policy.toml`.

### Tool credentials

Keep tool credentials, such as an OAuth token or an API key, out of `agentgateway/config.yaml`. That file is readable by every user on the gateway host (mode 644), because agentgateway runs as another user in its container, and upgrades merge it by hand. Put them in files that only you can read, and add them to the stack in `compose.override.yaml`, next to `compose.yaml`. Docker Compose reads that file too, and upgrades leave it alone (they replace `compose.yaml`).

- **A tool server in its own container**, such as a self-hosted email server, keeps its credentials itself. Give its service an `env_file` or a volume of its own, and the gateway never sees them:

  ```yaml
  # compose.override.yaml
  services:
    gmail-mcp:
      image: <the server's image>
      env_file: gmail.env   # chmod 600 gmail.env
  ```

- **If the gateway must send a credential**, for example an API key in a header to a hosted server, put it in `tools.env` (`umask 077`, then write `GMAIL_TOKEN=...` to it), pass that file to agentgateway, and write `${GMAIL_TOKEN}` in `agentgateway/config.yaml`. agentgateway replaces `${NAME}` with the variable when it reads its config, and refuses a config with a variable that is not set.

  ```yaml
  # compose.override.yaml
  services:
    agentgateway:
      env_file: tools.env
  ```

Never give a tool credential to the `tool-permit` service: it needs none. Anyone with root or Docker access on the gateway host can read a container's environment (`docker inspect`), as they can read the deployment folder.

To remove the demo mailbox, delete its target, and in `compose.yaml` delete the `demo-mail` service and the `demo-mail` entry under `depends_on`.

## The method policy

tool-permit reads every message that an agent sends through the gateway, and does one of three things with it: `allow` lets it through, `ask` holds it until you decide in the app, and `deny` refuses it at once and records the refusal. A message that a built-in rule allows leaves no record, because the built-in rules allow only protocol chatter. A message that a rule of yours allows is recorded in the history as approved, with the rule. Which one depends on the kind of message, and the built-in rules below decide for each kind. `policy.toml` in the deployment folder changes them. A change applies after `docker compose restart tool-permit`. A file that cannot be read, or that has a mistake in it, stops tool-permit from starting, so every call fails until you fix it.

The key of a rule is an MCP method such as `"tasks/update"`, a group such as `"tasks/*"`, `"*"` for everything, or one of the keys that start with `:` in the table below, for messages that have no method. The value is `"allow"`, `"ask"` or `"deny"`. Rules under `[defaults]` apply to every agent. Rules under `[agents.<name>]` apply to one agent, by the name in `agentgateway/config.yaml`.

```toml
[defaults]
"tasks/*" = "deny"

[agents.builder-vm-claude]
"tools/list" = "allow"
"tasks/update" = "ask"
```

The first match wins, in this order: the agent's exact key, the agent's longest matching group, the agent's `"*"`, then the same three under `[defaults]`, then the built-in rules. A message can match more than one key, for example a `tools/call` with an unknown header matches `"tools/call"` and `":unknown-header"`. Then the strictest outcome wins: `deny`, then `ask`, then `allow`. The app and the history show which rule decided a request that you did not decide yourself.

The built-in rules, from `BUILT_IN` in `crates/tool-permit/src/policy.rs`:

| Key | Built-in | What it is |
|---|---|---|
| `tools/call`, `resources/read`, `prompts/get` | ask | A tool call, a resource read, a prompt request. The hook holds these, with the full arguments on the card. |
| `tasks/update`, `tasks/cancel` | ask | The agent answers a task's question, or cancels a task. |
| `completion/complete`, `resources/subscribe`, `resources/unsubscribe`, `logging/setLevel`, `subscriptions/listen` | ask | Requests that send data to the tool server or change its state. A `_meta` key `io.modelcontextprotocol/logLevel` counts as `logging/setLevel`. |
| `notifications/progress` | ask | A progress notification from the agent. |
| `tasks/get` | allow | The agent polls a task that started from a call you approved. |
| `initialize`, `ping`, `server/discover`, `tools/list`, `resources/list`, `resources/templates/list`, `prompts/list` | allow | The handshake and the lists of what exists. |
| `notifications/initialized`, `notifications/cancelled`, `notifications/roots/list_changed` | allow | Protocol notifications. |
| `:stream` | allow | An HTTP GET: the agent opens the stream of messages from the tool server. |
| `:close-session` | allow | An HTTP DELETE: the agent closes its session. |
| `:reply` | ask | A JSON-RPC result or error with no method: the agent answers a question of the tool server. |
| `:repeat-initialize` | deny | An `initialize` on a session that already exists. Approving one would move the calls still waiting in that session to a new connection to the tool server. Claude Code and Codex do not send it. |
| `:unknown-meta` | ask | A `_meta` key that tool-permit does not know. The known ones are listed in `crates/tool-permit/src/gate.rs`. |
| `:unknown-header` | ask | An HTTP header that tool-permit does not know. The known ones are listed in `crates/tool-permit/src/gate.rs`. |
| any other `notifications/...` | ask | A notification that tool-permit does not know. |
| any other request method | deny | A method that tool-permit does not know. The gateway refuses these anyway. |

A message that tool-permit cannot read is refused before any rule applies: a body that is not UTF-8, not one JSON object, has a repeated key at any depth, or has a key that no JSON-RPC message has.

## Upgrade

```sh
git -C ~/tool-permit pull
cd ~/tool-permit-deploy
docker compose pull   # or build the image again, as in step 2
docker compose up -d
```

The deployment has its own copies of `compose.yaml`, `policy.toml` and the gateway config. When the repo changes them (`git -C ~/tool-permit log -p deploy/`), bring the changes over before `docker compose up -d`:

- `compose.yaml` has no secrets, so copy `deploy/compose.yaml` over it. It pins the agentgateway version.
- `policy.toml` has your rules, so keep yours. The comments at the top of `deploy/policy.toml` describe the current format.
- `agentgateway/config.yaml` has the hashes of your agent keys, so merge by hand: take everything from `deploy/agentgateway/config.yaml` except the `keys:` list under `apiKey`, and keep your `keys:` list and your `targets`. `diff deploy/agentgateway/config.yaml ~/tool-permit-deploy/agentgateway/config.yaml` shows what differs. Then [check the gateway config](#check-the-gateway-config). A new tool-permit checks your file against the config that it ships with, so after an upgrade that changed the policies, tool-permit refuses every message until you have merged them. The app says what is missing.

**From a deployment made before the gate.** tool-permit now reads every message, not only tool calls, and a deployment from before 2026-11-09 lacks the files for it. tool-permit does not start without `policy.toml`, and the gateway sends nothing to the gate without the `extAuthz` block. Do these once:

1. Copy `deploy/compose.yaml` over your `compose.yaml`, and `deploy/policy.toml` to `policy.toml` in the deployment folder.
2. In `agentgateway/config.yaml`, under `mcp.policies`, add the `requestHeaderModifier`, `localRateLimit` and `extAuthz` blocks from `deploy/agentgateway/config.yaml`, and under `mcpGuardrails.processors[0].methods` add `"prompts/get": full` and `"tasks/*": response`.
3. `docker compose up -d`, then check `docker compose logs tool-permit` for `policy_rules` in the start-up line, and [check the gateway config](#check-the-gateway-config). The check lists each block that is still missing.

### Check the gateway config

tool-permit sees a message only if the gateway sends it. Two blocks under `mcp.policies` in `agentgateway/config.yaml` do that: `extAuthz` sends every message to the gate, and `mcpGuardrails` sends each tool call, resource read and prompt request to the hook. The gate leaves those calls to the hook. So if a hand edit loses the `mcpGuardrails` block, tool calls run with no card, and if it loses `extAuthz`, `tasks/update`, replies and the other messages pass with no card. The gateway itself says nothing about a missing block.

**tool-permit checks the file itself.** The compose stack gives tool-permit a read-only view of `agentgateway/config.yaml` (`TOOL_PERMIT_GATEWAY_CONFIG`). Before each message, tool-permit compares the `mcp.policies` of the file with the ones in the config that it ships with. While they differ, it refuses every message, the agent gets an error that says so, and the app shows a notice with what is wrong. When you repair the file, messages pass again 5 seconds later; nothing needs a restart. The wait is there because the gateway loads a changed file a moment after tool-permit can read it, and until then it still runs the old one. The same 5 seconds follow every change of the file and every start of tool-permit; during them an agent gets an error that says to try again. These may differ from the shipped config:

- your `keys:` list and your `targets`;
- the numbers of `localRateLimit`;
- the `host` of the gate and of the hook;
- the `requestTimeout` of the gate and of the hook, and `config.mcp.sessionTtl`, which must each be longer than `TOOL_PERMIT_MAX_WAIT`.

Anything else under `mcp.policies` must be as shipped, and a key that is written twice fails. The check does not read the rest of the file: if you add another listener or route to the gateway yourself, nothing checks it.

To run the same check by hand, in the deployment folder on the gateway host:

```sh
docker compose exec tool-permit tool-permit check-config
```

It prints `OK`, or one line for each problem. Before the stack is up, use `docker compose run --rm --no-deps tool-permit check-config`.

The check has two limits. It reads the file, not what the gateway has loaded: the 5 seconds cover a gateway that loads a changed file as usual, but a gateway that could not read the new file, or did not notice the change, keeps running the old one. And if both blocks are gone, tool-permit gets no message that it could refuse, and only the notice in the app tells you. So after a change to `agentgateway/config.yaml`, also send two messages through the gateway:

```sh
KEY=$(grep -m 1 '^AGENT_KEY_' secrets.env | cut -d= -f2)
URL=http://127.0.0.1:3917/mcp

# 1. The gate: a ping with a header that tool-permit does not know.
curl -sS $URL \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'X-Gate-Check: 1' \
  -d '{"jsonrpc":"2.0","id":1,"method":"ping"}'

# 2. The hook: start a session, then call a tool that does not exist.
SESSION=$(curl -sS -o /dev/null -D - $URL \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"hook-check","version":"0"}}}' \
  | tr -d '\r' | awk 'tolower($1) == "mcp-session-id:" { print $2 }')
curl -sS $URL \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Mcp-Session-Id: $SESSION" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"hook_check","arguments":{}}}'
```

Use your `TOOL_PERMIT_GATEWAY_PORT` if you changed it. Each of the two must wait, and the app must show a card for it: a `ping` with the unknown header `x-gate-check`, then a call of the tool `hook_check` (with more than one tool server, the card says tool `check` on the server `hook`). Deny each card, and `curl` prints the denial. If one of them answers at once instead:

- with "changed a moment ago", you sent it within 5 seconds of the change: send it again;
- with "fails its check", tool-permit found the problem itself: the app and `check-config` list it;
- with anything else, the gateway did not send the message to tool-permit. Compare the `mcp.policies` of your config with the one in `deploy/agentgateway/config.yaml`, and restart the gateway (`docker compose restart agentgateway`) so that it reads the file again.

**At each agentgateway upgrade**, follow the steps at the top of `scripts/fetch-agentgateway.sh`, and re-check the method and field lists in `crates/tool-permit/src/policy.rs` and `crates/tool-permit/src/gate.rs` against what the new version accepts. The policy cannot list what it has not seen: a new MCP method gets the built-in `deny`, a new notification gets `ask`. The same applies to a new version of Claude Code or Codex: a new `_meta` key or header shows up as an extra approval card on each call until it is added to the known list in `gate.rs`.

## Back up and move

The `tool-permit_data` volume has the request history (`tool-permit.db`, with its `-wal` and `-shm` files) and the key for push notifications (`vapid-private-key`). With a new push key, turn notifications off and on again on each device. The deployment folder has the owner token and the agent keys, and any tool credentials and `compose.override.yaml` that you added.

To back up, stop the stack first:

```sh
cd ~/tool-permit-deploy
docker compose stop
docker run --rm -v tool-permit_data:/data:ro -v "$PWD":/backup alpine \
  tar czf /backup/tool-permit-data.tgz -C /data .
docker compose start
```

To move to a new host, copy the deployment folder and the backup there; the owner token and the agent keys stay the same. Then, in the copied folder, restore before the first start:

```sh
docker compose create
docker run --rm -v tool-permit_data:/data -v "$PWD":/backup:ro alpine \
  tar xzpf /backup/tool-permit-data.tgz -C /data
docker compose up -d
```

Then, on each agent machine, run `scripts/connect-agent.sh` again with the new URL.

## Turn it off

On the gateway host:

```sh
cd ~/tool-permit-deploy
docker compose down                 # keeps the history; add -v to delete it and the push key
tailscale serve --https=8445 off
tailscale serve --https=3918 off    # if you served the gateway
```

On each agent machine, run `claude mcp remove --scope user tool-permit`, and delete the `[mcp_servers.tool-permit]` table from `~/.codex/config.toml`.

## Troubleshooting

- **The agent cannot connect, or gets HTTP 401.** Run `scripts/connect-agent.sh` again on the agent's machine: it says whether the gateway cannot be reached or refuses the key. If the gateway cannot be reached, check `tailscale serve status` on the gateway host, and the tags and grants of step 7. To test a key on the gateway host itself:

  ```sh
  curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:3917/mcp \
    -H "Authorization: Bearer <agent key>" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
  ```

  It prints 200 for a valid key, and 401 for a wrong one.
- **Every call fails at once.** If the error says that the agentgateway config fails its check, open the app: a notice lists what is wrong with `agentgateway/config.yaml` ([Check the gateway config](#check-the-gateway-config)). Otherwise tool-permit is down, so the gateway denies each call. Check `docker compose ps` and `docker compose logs tool-permit`.
- **No notification arrives.** On iPhone, open the app from the Home Screen, and check Settings, Notifications, tool-permit. In the app, **Send a test** says how many devices got the test. If the app says notifications are blocked, allow them in the browser's settings for the site.
- **The phone cannot open the app.** Turn on Tailscale on the phone, and check `tailscale serve status` on the gateway host.
