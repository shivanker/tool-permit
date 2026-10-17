# tool-permit

Approve your AI agents' tool calls from your phone.

tool-permit holds each tool call that an agent makes through [agentgateway](https://github.com/agentgateway/agentgateway). Your phone gets a push notification, you approve or deny the call in a web app, and the agent gets the result or your reason. tool-permit records each request, each decision and each tool result.

> **Status:** early development (v0.1 in progress). It works end to end: agents connect to agentgateway, tool-permit holds their calls, your phone gets a notification, and you decide in the web app. The history is kept in SQLite, in the `data` volume. Passkey login comes next; until then you sign in with a long random token.

## Quick start

You need Docker. The image is `ghcr.io/shivanker/tool-permit`. While the repo is private, run `docker login ghcr.io` first, or build the image with `docker build -t ghcr.io/shivanker/tool-permit:main .`.

1. Create a deployment with an API key for each agent:

   ```sh
   scripts/new-deployment.sh ~/tool-permit-deploy claude-code codex
   ```

   The owner token and the agent keys are in `~/tool-permit-deploy/secrets.env`.

2. Start it:

   ```sh
   cd ~/tool-permit-deploy && docker compose up -d
   ```

   This starts tool-permit, agentgateway and `demo-mail`, a demo mailbox with fake email. Add your own tool servers under `targets` in `agentgateway/config.yaml`.

3. Open http://127.0.0.1:7300 and sign in with `TOOL_PERMIT_OWNER_TOKEN`. To use your phone, serve the app with HTTPS on your [tailnet](https://tailscale.com/kb/1312/serve):

   ```sh
   tailscale serve --bg --https=8445 7300
   ```

   Open `https://<host>.<tailnet>.ts.net:8445` on the phone. To sign in without typing the long token, get a one-time code (it works once, for 10 minutes):

   ```sh
   docker compose exec tool-permit tool-permit sign-in-code
   ```

   A device that is signed in can also show a code: **Sign in another device**, at the bottom of the app. Then tap **Turn on notifications**. On iPhone, first add the app to the Home Screen (Share, then Add to Home Screen), open it from there, and sign in there: iOS sends notifications only to installed web apps.

4. Connect your agents to `http://127.0.0.1:3917/mcp`, each with its own key.

   Claude Code:

   ```sh
   claude mcp add --scope user --transport http tool-permit http://127.0.0.1:3917/mcp \
     --header "Authorization: Bearer $AGENT_KEY_CLAUDE_CODE"
   ```

   Codex (`~/.codex/config.toml`). A call can wait for you for up to 12 hours, so raise the tool timeout:

   ```toml
   [mcp_servers.tool-permit]
   url = "http://127.0.0.1:3917/mcp"
   http_headers = { Authorization = "Bearer <AGENT_KEY_CODEX>" }
   tool_timeout_sec = 43500
   ```

The design is in [docs/architecture.md](docs/architecture.md).

## License

[MIT](LICENSE)
