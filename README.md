# tool-permit

Approve your AI agents' tool calls from your phone.

tool-permit holds each tool call that an agent makes through [agentgateway](https://github.com/agentgateway/agentgateway). Your phone gets a push notification, you approve or deny the call in a web app, and the agent gets the result or your reason. tool-permit also reads every other message that an agent sends, and holds or refuses the ones that could carry data or an instruction to a tool server, apart from a short list of protocol messages and fields that pass without a card ([docs/trust.md](docs/trust.md#limits-chosen-not-to-fix) lists them). It records each request, each decision and each tool result.

> **Status:** early development (v0.1 in progress). It works end to end: agents connect to agentgateway, tool-permit holds their calls, your phone gets a notification, and you decide in the web app. The history is kept in SQLite, in the `data` volume. You sign in with a long random token, or on another device with a one-time code; passkey login is planned.

## Quick start

You need Docker. While the repo is private, the image `ghcr.io/shivanker/tool-permit` is private too: run `docker login ghcr.io` first, or build the image with `docker build -t ghcr.io/shivanker/tool-permit:main .`.

1. Create a deployment with an API key for each agent. The owner token and the agent keys are in `~/tool-permit-deploy/secrets.env`.

   ```sh
   scripts/new-deployment.sh ~/tool-permit-deploy claude-code codex
   ```

2. Start it. This starts tool-permit, agentgateway and `demo-mail`, a demo mailbox with fake email.

   ```sh
   cd ~/tool-permit-deploy && docker compose up -d
   ```

3. Open http://127.0.0.1:7300 and sign in with `TOOL_PERMIT_OWNER_TOKEN`.

4. Connect your agents to `http://127.0.0.1:3917/mcp`, each with its own key, and ask one to search the demo mailbox.

This runs everything on one machine, to try it out. For real use, run the agents on another machine, which cannot read the owner token: [docs/deploy.md](docs/deploy.md) has that setup, with the phone app and its notifications, connecting agents (`scripts/connect-agent.sh`), the boundary between the two machines, more agents and tool servers, upgrades, backups, and troubleshooting.

The design is in [docs/architecture.md](docs/architecture.md). [docs/trust.md](docs/trust.md) says what tool-permit guarantees, which tests prove it, and what it does not protect against. To work on tool-permit, see [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
