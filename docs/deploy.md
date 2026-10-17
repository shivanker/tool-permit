# Deploy tool-permit

This guide sets up tool-permit on a new machine, from a fresh checkout. At the end, each tool call of your agents waits for your approval, and your phone gets a notification for it.

## What runs where

- **The host** runs the docker compose stack: tool-permit, agentgateway and `demo-mail`, a demo mailbox with fake email. The host keeps the owner token and the request history.
- **Agents** (Claude Code, Codex) connect to agentgateway on the host, each with its own API key. They can run on the host, or on other machines on your [tailnet](https://tailscale.com/kb/1136/tailnet).
- **Your phone** opens the approval app over HTTPS on your tailnet.

Choose a host where your agents cannot read files. An agent that can read the deployment folder can read the owner token, and with it approve its own calls. (Passkeys will fix this.)

## 1. Prepare the host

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

After each push to `main`, CI tests the image and publishes it as `ghcr.io/shivanker/tool-permit:main`, for linux/amd64 only. Choose one:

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

The script creates the folder with:

- `compose.yaml`: a copy of `deploy/compose.yaml`.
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

On the host, serve the app with HTTPS on your tailnet. Any free port works. Run it with `sudo` unless your user is the Tailscale operator.

```sh
tailscale serve --bg --https=8445 7300
tailscale serve status   # shows the URL: https://<host>.<tailnet>.ts.net:8445
```

On the phone, with Tailscale on:

1. **Open the app.** On iPhone, open the URL in Safari, tap Share, then **Add to Home Screen**, and open tool-permit from the Home Screen. iOS sends notifications only to web apps on the Home Screen, and the Home Screen app has its own sign-in. On Android, open the URL in Chrome.
2. **Sign in.** Instead of typing the long owner token, get a one-time code on the host. A code works once, for 10 minutes. A device that is signed in can also show a code: **Sign in another device**, at the bottom of the app.

   ```sh
   docker compose exec tool-permit tool-permit sign-in-code
   ```

3. **Turn on notifications.** Tap **Turn on notifications** and allow them. Then tap **Send a test**, at the bottom of the app.

On a computer, open the same URL, or http://127.0.0.1:7300 on the host.

## 6. Connect your agents

Each agent connects to agentgateway with its own key from `secrets.env`. The URL depends on where the agent runs:

- **On the host:** `http://127.0.0.1:3917/mcp`
- **On another machine on your tailnet:** serve the gateway with HTTPS too. On the host, run the command below, and then use `https://<host>.<tailnet>.ts.net:3918/mcp`. The gateway refuses a request without a valid agent key (HTTP 401). Do not use `tailscale funnel`: it publishes the port on the internet.

  ```sh
  tailscale serve --bg --https=3918 3917
  ```

Copy each key to the machine of its agent over a private channel, and keep it out of git.

A call can wait for you for 12 hours (`TOOL_PERMIT_MAX_WAIT`). Give each agent a tool timeout a little longer than that, so that the agent does not give up first.

**Claude Code.** For all projects of your user (`timeout` is in milliseconds: 12 hours and 5 minutes):

```sh
claude mcp add-json --scope user tool-permit '{
  "type": "http",
  "url": "http://127.0.0.1:3917/mcp",
  "headers": { "Authorization": "Bearer <AGENT_KEY_CLAUDE_CODE>" },
  "timeout": 43500000
}'
claude mcp list   # tool-permit: ... - ✓ Connected
```

**Codex.** Add to `~/.codex/config.toml`:

```toml
[mcp_servers.tool-permit]
url = "http://127.0.0.1:3917/mcp"
http_headers = { Authorization = "Bearer <AGENT_KEY_CODEX>" }
tool_timeout_sec = 43500
```

**Check it.** Start a new agent session and ask: "Search the demo mailbox for invoice." The call shows in the app, and your phone gets a notification. Approve it, and the agent gets 2 emails.

## Add or remove an agent

agentgateway reloads its config when the file changes. In the deployment folder, create a key and print its hash (on macOS, use `shasum -a 256` instead of `sha256sum`):

```sh
key="tp_$(openssl rand -hex 32)"
echo "AGENT_KEY_LAPTOP=$key" >> secrets.env
printf '%s' "$key" | sha256sum
```

Then add the hash under `keys:` in `agentgateway/config.yaml`:

```yaml
      - keyHash: sha256:<the hash>
        metadata:
          agent: laptop
```

To remove an agent, delete its entry. If a change does not take effect, run `docker compose restart agentgateway`.

## Add tool servers

Agents see only the tools behind the gateway. Add each MCP server as an entry under `targets` in `agentgateway/config.yaml`, like `demo-mail`. agentgateway runs in Docker, so `127.0.0.1` in its config is the container, not the host. With more than one target, agentgateway puts the target name in front of each tool name. For servers that need credentials, or that run as a command, see the [agentgateway docs](https://agentgateway.dev/docs/).

To remove the demo mailbox, delete its target, and in `compose.yaml` delete the `demo-mail` service and the `demo-mail` entry under `depends_on`.

## Upgrade

```sh
git -C ~/tool-permit pull
cd ~/tool-permit-deploy
docker compose pull   # or build the image again, as in step 2
docker compose up -d
```

The deployment has its own copies of `compose.yaml` and the gateway config. When the repo changes them (`git -C ~/tool-permit log -p deploy/`), copy `deploy/compose.yaml` over, since it has no secrets. Change `agentgateway/config.yaml` by hand, to keep the agent keys. `compose.yaml` pins the agentgateway version.

## Back up and move

The `tool-permit_data` volume has the request history (`tool-permit.db`, with its `-wal` and `-shm` files) and the key for push notifications (`vapid-private-key`). With a new push key, turn notifications off and on again on each device. The deployment folder has the owner token and the agent keys.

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

Then point the agents at the new host's URL.

## Turn it off

```sh
cd ~/tool-permit-deploy
docker compose down                 # keeps the history; add -v to delete it and the push key
tailscale serve --https=8445 off
tailscale serve --https=3918 off    # if you served the gateway
```

On each agent machine, run `claude mcp remove --scope user tool-permit`, and delete the `[mcp_servers.tool-permit]` table from `~/.codex/config.toml`.

## Troubleshooting

- **The agent cannot connect, or gets HTTP 401.** Check the header: `Authorization: Bearer tp_...`, with the agent's key from `secrets.env`. To test a key without an agent:

  ```sh
  curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:3917/mcp \
    -H "Authorization: Bearer <agent key>" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
  ```

  It prints 200 for a valid key, and 401 for a wrong one.
- **Every call fails at once.** tool-permit is down, so the gateway denies each call. Check `docker compose ps` and `docker compose logs tool-permit`.
- **No notification arrives.** On iPhone, open the app from the Home Screen, and check Settings, Notifications, tool-permit. In the app, **Send a test** says how many devices got the test. If the app says notifications are blocked, allow them in the browser's settings for the site.
- **The phone cannot open the app.** Turn on Tailscale on the phone, and check `tailscale serve status` on the host.
