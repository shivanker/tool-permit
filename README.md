# tool-permit

Approve your AI agents' tool calls from your phone.

tool-permit is a small gateway for one person or one household. It holds the credentials of your accounts, shows tools to your coding agents over MCP, and holds chosen calls until you approve them in a web app on your phone. The agents never get the credentials.

The first release does one job: an agent asks to send an email from your Gmail, you see exactly what will be sent, and you approve or deny it.

> **Status:** version 2 is being built and does not work yet. The plan is in [docs/plan-v2.md](docs/plan-v2.md) and the design in [docs/design.md](docs/design.md). The previous version, a Rust service behind agentgateway, is at the tag [`rust-v1`](https://github.com/shivanker/tool-permit/tree/rust-v1).

## How it works

- Each person has a profile, with their own agents, connections, rules, approvals and history. Agents connect to `/mcp/<profile>` with an agent key.
- An agent calls a tool. A rule says allow, ask or deny; the default is ask.
- For ask, your phone gets a notification. The card shows the agent, the sending account, the recipients, the subject and the body.
- You approve, and tool-permit sends the call to Google with your token. If Google asks for its own confirmation, it shows on the same screen.
- The agent waits up to 45 seconds. After that it gets a receipt and can ask for the outcome later, so an approved call still runs after the agent has gone.

It runs on Vercel (Hobby) with Neon Postgres, or with Docker and Postgres.

## Working on it

See [AGENTS.md](AGENTS.md) for the layout, the setup, the commands and the rules.

## License

[MIT](LICENSE)
