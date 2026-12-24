# Deploying tool-permit

This guide sets up a tool-permit server from nothing. There are two ways to run it; pick one:

- **[Vercel and Neon](#vercel-and-neon):** no machine to look after, free plans. Start here if unsure.
- **[Docker](#docker):** one machine that you run, with Compose and a reverse proxy.

Both need a **[Google OAuth client](#google)** (so the server can send mail from your Gmail) and end with **[connecting agents](#connecting-agents)**.

Commands are run in a clone of the repository unless a step says otherwise:

```sh
git clone https://github.com/shivanker/tool-permit.git
cd tool-permit
npm ci --ignore-scripts
```

## Before you start: two host names

The server answers on two host names, and tells them apart by the `Host` of each request:

| | Who uses it | What it serves |
|---|---|---|
| `APP_ORIGIN`, for example `https://permit.example.com` | You, on your phone | The approval app (`/`) and its API (`/api/*`) |
| `MCP_ORIGIN`, for example `https://agents.permit.example.com` | Your agents | `/mcp/<profile>` and nothing else |

They are separate so that your login cookie is never sent with agent traffic. Any other host name gets 404.

**Choose `APP_ORIGIN` for good before you enrol a passkey.** A passkey is tied to the app's host name. If the name changes later, your passkeys stop working, and each person has to enrol again with a recovery link (`setup-link <profile> --recover`).

A **profile** is one person: their own passkeys, agents, connections and history. `PROFILES` lists them, as `name:Display Name` separated by commas, for example `alice:Alice,bob:Bob`. Profiles are kept apart, but people who do not trust each other should use separate deployments.

## Google

The server signs in to Gmail with an OAuth client that you create in Google Cloud. Do this once; both kinds of deployment use it. It follows Google's guide, [Configure the Google Workspace MCP servers](https://developers.google.com/workspace/guides/configure-mcp-servers) (read on 2026-11-29).

You need `APP_ORIGIN` first: the client names `<APP_ORIGIN>/oauth/callback` as its redirect address.

There are two ways. **Personal mode** is quicker but works only for the Google account that sets it up. Use the **full setup** if more than one person (more than one Google account) will sign in, or if you are not sure.

### Full setup

1. **Create a project.** Open <https://console.cloud.google.com/projectcreate>, enter a name such as `tool-permit`, and click **Create**. Make sure the new project is selected at the top of the page for the next steps.
2. **Turn on the Gmail API and the Gmail MCP API.** Open <https://console.cloud.google.com/flows/enableapi?apiid=gmail.googleapis.com,gmailmcp.googleapis.com> and click **Enable**. (With the `gcloud` command line instead: `gcloud services enable gmail.googleapis.com gmailmcp.googleapis.com --project=<PROJECT_ID>`.)
3. **Set up the consent screen.** Open **Google Auth Platform → Branding** (<https://console.cloud.google.com/auth/branding>). If it says "Google Auth Platform not configured yet", click **Get started** and fill in:
   - **App name:** `tool-permit`. **User support email:** your address. Click **Next**.
   - **Audience:** **External** (choose **Internal** only if all users are in your own Google Workspace organisation). Click **Next**.
   - **Contact information:** your address. Click **Next**.
   - Tick **I agree to the Google API Services: User Data Policy**, click **Continue**, then **Create**.
4. **Add the scopes.** Open **Data Access** (<https://console.cloud.google.com/auth/scopes>) and click **Add or remove scopes**. Under **Manually add scopes**, paste these three lines, click **Add to table**, then **Update**, then **Save**:

   ```
   https://www.googleapis.com/auth/gmail.send
   openid
   https://www.googleapis.com/auth/userinfo.email
   ```

   `gmail.send` lets the server send mail and nothing else: it cannot read your mailbox. Google's `send_message` tool accepts it. `openid` and `email` tell the server which account signed in. (Google's guide lists wider Gmail scopes for its own examples; tool-permit asks only for these.)
5. **Publish the app.** Open **Audience** (<https://console.cloud.google.com/auth/audience>) and, under **Publishing status**, click **Publish app**, then **Confirm**. The status becomes **In production**.
   - Why: while an External app is **Testing**, Google lets its sign-ins lapse after 7 days, and you would have to connect Gmail again every week.
   - What it means: the app is not verified by Google, so when you connect Gmail, Google shows **"Google hasn't verified this app"**. That warning is about your own project; click **Advanced**, then **Go to tool-permit (unsafe)**, and continue. An unverified app is limited to 100 users, far more than this needs. Verification is not needed for your own use.
   - If you would rather stay in **Testing**, add each person's Google address under **Test users**, and expect to reconnect every 7 days.
6. **Create the client.** Open **Clients → Create client** (<https://console.cloud.google.com/auth/clients/create>):
   - **Application type:** **Web application**. **Name:** `tool-permit`.
   - Under **Authorized redirect URIs**, click **+ Add URI** and enter `<APP_ORIGIN>/oauth/callback`, for example `https://permit.example.com/oauth/callback`. It must match exactly: https, the host name, no trailing slash.
   - Tick **Use this client for an AI-powered agent**. Without it, Google refuses every request with a generic `invalid token` error.
   - Click **Create**.
7. **Keep the client id and secret.** The dialog shows the **Client ID** and the **Client secret**; click **Download JSON** or copy both into your password manager now, because the secret may not be shown in full again. They become `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the steps for [Vercel](#4-set-the-configuration) or [Docker](#3-fill-in-the-configuration).

### Personal mode

If one person, signing in with the Google account that owns the project, is all you need:

1. Open <https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true>.
2. Under **Select project**, choose a project or click **Create a new project**.
3. Enter a **Name**. Leave **Application type** on **Web application**. Under **Authorized redirect URIs**, add `<APP_ORIGIN>/oauth/callback`. Check that **Use this client for an AI-powered agent** is ticked.
4. Tick **I agree to the Google API Services: User Data Policy** and click **Continue**. Google turns on the Workspace APIs and MCP services and creates the client, with no consent screen and no verification.
5. Copy the **Client ID** and **Client secret** (step 7 above).

### What this guide could not check

- Whether personal-mode sign-ins also lapse after 7 days, and which scopes a personal-mode client allows. Google's guide does not say.
- That Gmail's MCP server accepts a token with only `gmail.send`, `openid` and `email` end to end. Google's reference for `send_message` lists `gmail.send` as enough, but this is checked in milestone M0 with a real account.
- The exact labels in the Cloud console, which Google changes from time to time. The links above go to the right pages.

## Vercel and Neon

One Vercel project runs the server as one function; Neon is the Postgres. The server serves the web app itself, from memory, with its own security headers (see `docs/design.md`, "Hosting").

### 1. Install the tools

- Node.js 24 and `openssl`.
- The Vercel command line: `npm install -g vercel`, then `vercel login`.

### 2. Create the project

In the clone:

```sh
vercel link
```

Answer **No** to "Link to an existing project?" (unless you made it in the dashboard already), choose your team, and name it, for example `tool-permit`. This writes `.vercel/project.json`, which git ignores. `vercel.json` already sets the framework (Hono), the build, the region (`lhr1`, London; change it to be near you and your database) and the daily job.

### 3. Create the database

```sh
vercel integration add neon
```

This creates a free Neon database through the Vercel Marketplace and connects it to the project. (In the dashboard instead: the project → **Storage** → **Create Database** → **Neon**.) Choose the region nearest the function's (for `lhr1`: Europe, London). When asked which environments to connect, include **Production**. It sets `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (direct), which is what the server reads.

### 4. Set the configuration

Decide the two host names first ([why](#before-you-start-two-host-names)):

- **Without a domain of your own:** the project gets `https://<project>.vercel.app` (shown under the project's **Domains**). Use it as `APP_ORIGIN`. For `MCP_ORIGIN`, add a second free name: the project → **Settings** → **Domains** → **Add Domain**, enter for example `<project>-mcp.vercel.app`, and pick **Production**. A `*.vercel.app` name is free if nobody has it.
- **With your own domain:** `vercel domains add permit.example.com <project>` and `vercel domains add agents.permit.example.com <project>`, then create the DNS records that the command (or the dashboard) shows you.

Then add each variable to **Production**. The commands read the value from standard input, so a secret is never shown on the screen or kept in your shell history. `--sensitive` stores a value that nobody can read back, not even you; `--no-sensitive` keeps it readable.

```sh
# The host names and the profiles: not secret.
printf '%s' 'https://permit.example.com'        | vercel env add APP_ORIGIN production --no-sensitive
printf '%s' 'https://agents.permit.example.com' | vercel env add MCP_ORIGIN production --no-sensitive
printf '%s' 'alice:Alice'                       | vercel env add PROFILES   production --no-sensitive

# Secrets made on the spot and never shown.
openssl rand -base64 32 | tr -d '\n' | vercel env add BETTER_AUTH_SECRET production --sensitive
openssl rand -base64 32 | tr -d '\n' | vercel env add VAULT_KEY          production --sensitive
openssl rand -base64 32 | tr -d '\n' | vercel env add HISTORY_KEY        production --sensitive
openssl rand -hex 32    | tr -d '\n' | vercel env add CRON_SECRET        production --sensitive

# The Google client from the Google part. read -rs reads without echoing.
printf '%s' 'xxxxxxxx.apps.googleusercontent.com' | vercel env add GOOGLE_CLIENT_ID production --no-sensitive
read -rs secret && printf '%s' "$secret" | vercel env add GOOGLE_CLIENT_SECRET production --sensitive; unset secret

# Push notifications: a VAPID key pair from the web-push package the server uses.
keys="$(npx web-push generate-vapid-keys --json)"
printf '%s' "$keys" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).publicKey)'  | vercel env add VAPID_PUBLIC_KEY  production --no-sensitive
printf '%s' "$keys" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).privateKey)' | vercel env add VAPID_PRIVATE_KEY production --sensitive
unset keys
printf '%s' 'mailto:you@example.com' | vercel env add VAPID_SUBJECT production --no-sensitive
```

What each one is for:

| Variable | For |
|---|---|
| `APP_ORIGIN`, `MCP_ORIGIN` | The two host names, with `https://` and no trailing slash. |
| `PROFILES` | The people, `name:Display Name,...`. |
| `BETTER_AUTH_SECRET` | Signs login cookies. Changing it signs everyone out. |
| `VAULT_KEY` | Encrypts the Google tokens. If it is lost, connect Gmail again; nothing else is lost. |
| `HISTORY_KEY` | Encrypts call arguments and results. If it is lost, past calls' bodies cannot be shown. |
| `CRON_SECRET` | The password Vercel's daily job sends; the server refuses the job without it. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | The Google client. Without them no Gmail can be connected. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Push notifications. Without them nothing is pushed; the app still works. |
| `DATABASE_URL`, `DATABASE_URL_UNPOOLED` | Set by the Neon integration. |

Optional: `CALL_LIFETIME_SECONDS` (default 1200, how long a call waits for you) and `HOLD_SECONDS` (default 45, how long an agent's request waits for your answer).

A sensitive value cannot be read back. If you want a copy of `VAULT_KEY` or `HISTORY_KEY`, generate it into your password manager first and pipe it from there instead of from `openssl`.

### 5. Deploy

```sh
scripts/deploy-vercel.sh --prod
```

The build installs the packages, builds the web app into `public/`, and runs the database migrations; then Vercel puts the function live on both host names. The script deploys a copy of the files without the `.git` folder, because the Hobby plan refuses a deployment whose Git commit author is not the Vercel account. Deploy again the same way after every change, and after changing a variable (a deployment keeps the values it was built with).

Check it:

```sh
curl -sS https://permit.example.com/api/health          # {"ok":true}
curl -sS -o /dev/null -w '%{http_code}\n' https://agents.permit.example.com/   # 404
```

and open `APP_ORIGIN` in a browser: you should see the sign-in page.

### 5b. Or: deploy from Git, from a branch only you can update

Use this instead of the script when other people or coding agents can push to the repository. Whoever can update the branch that Vercel deploys can run code that reads the vault key and the database. So Vercel must deploy a branch that only you can update, not the branch they push to.

1. **Protect a `release` branch on GitHub.** In the repository, open **Settings → Rules → Rulesets → New ruleset → New branch ruleset**:
   - **Enforcement status:** Active.
   - **Bypass list:** add **Repository admin**, "Always allow".
   - **Target branches:** include by pattern `release`.
   - **Branch rules:** **Restrict creations**, **Restrict updates**, **Restrict deletions** and **Block force pushes**.

   Save it, then create the branch as the admin: `git push origin main:release`. From an account that has only write access, check that a push to `release` is refused.
2. **Connect the repository to the Vercel project** (the project → **Settings → Git**) and make `release` the production branch (**Settings → Environments → Production → Branch Tracking**).
3. **Give every variable and the database to Production only.** A push to any other branch builds a preview, and a preview must find no keys and no database. Its build then fails at the migrations, which does no harm.
4. **To release,** read the changes, then move `release` yourself: `git push origin main:release`, or a pull request from `main` into `release` that you merge. Vercel builds and deploys it. On the Hobby plan the commits must be authored by the GitHub account that is connected to the Vercel account.

Do not store a token for this repository in tool-permit so that a release can be approved there: a call that got through without your approval could then replace the server ([keys.md](keys.md), "Keys that can take over tool-permit").

Step 1 was checked on this repository on 2026-12-24. Steps 2 to 4 follow Vercel's documentation and were not yet tried.

### 6. Make a setup link and enrol your passkey

The setup link is made by the command line, against the database, from a machine you trust (your laptop). It needs the database's URL, the app origin and the profiles; the other keys it does not use, so throwaway values fill them in.

1. Get the pooled connection string from Neon: the Vercel project → **Storage** → your database → **Open in Neon** → **Connect**; copy the URL that starts with `postgresql://`.
2. In the clone, run (paste the URL when `read` waits; it is not shown):

   ```sh
   read -rs DATABASE_URL && export DATABASE_URL
   APP_ORIGIN=https://permit.example.com \
   MCP_ORIGIN=https://agents.permit.example.com \
   PROFILES='alice:Alice' \
   BETTER_AUTH_SECRET="$(openssl rand -base64 32)" \
   VAULT_KEY="$(openssl rand -base64 32)" \
   HISTORY_KEY="$(openssl rand -base64 32)" \
   node src/cli.ts setup-link alice
   unset DATABASE_URL
   ```

   `PROFILES` must be the same as on Vercel. It prints `https://permit.example.com/setup#...`, valid for 24 hours and usable once.
3. Open the link on your phone, register a passkey, and then a second one as a backup when the app asks. Each person gets their own link for their own profile.

A link made with `--recover` (`setup-link alice --recover`) adds a passkey to a profile that has some already, for a lost phone.

`vercel env pull` cannot help here: it does not return sensitive values.

### 7. The daily job

`vercel.json` schedules `/api/cron/daily` at 04:00 UTC. On the Hobby plan it runs once a day, at some minute within that hour. It expires old calls and removes results and arguments that are past their keeping time. Nothing depends on it for safety. To run it now: `vercel crons run /api/cron/daily`.

Vercel calls it on the deployment's own address (`<project>-<id>-<team>.vercel.app`), not on your domains; the server lets only this path through there, and only with `CRON_SECRET`.

### What the free plans limit

- **Vercel Hobby** is for personal, non-commercial use. A function runs at most 300 seconds (an agent's request is held 45). Cron jobs run at most once a day. There are monthly limits on invocations, active CPU time and data transfer; going over one can pause the project until the next month, and then every agent call is refused (the server fails closed). The current numbers are at <https://vercel.com/docs/limits> and <https://vercel.com/docs/plans/hobby>.
- **Neon Free:** the database sleeps after 5 minutes without queries, so the first request after a pause is slower by a moment. There are limits on storage and compute hours per month; see <https://neon.com/pricing>. tool-permit polls nothing around the clock, so an idle deployment costs nothing.
- **Vercel Deployment Protection** (on by default) asks for a Vercel login on preview and deployment addresses. It does not apply to your production domains, so the app and the agents' endpoint work normally.

## Docker

One image runs the server and serves the web app; Compose adds Postgres. A reverse proxy in front of it holds the TLS certificates and both host names.

### 1. What you need

- A Linux machine with Docker and Docker Compose 2.24 or later (`docker compose version`).
- Two DNS names pointing at the machine, for example `permit.example.com` and `agents.permit.example.com`.
- A reverse proxy with TLS (the example uses [Caddy](https://caddyserver.com), which gets certificates by itself).

### 2. Get the files

```sh
git clone https://github.com/shivanker/tool-permit.git
cd tool-permit/deploy
```

### 3. Fill in the configuration

```sh
cp .env.example .env
chmod 600 .env
```

Edit `.env`. Every line is explained in the file. Make the secrets with `openssl rand -base64 32` (`BETTER_AUTH_SECRET`) and `openssl rand -hex 24` (`POSTGRES_PASSWORD`), the VAPID keys with `npx web-push generate-vapid-keys` (in the clone, after `npm ci --ignore-scripts`), and put in the [Google client](#google). `.env` never goes into git or into the image.

The vault key and the history key are files, given to the container as Docker secrets:

```sh
mkdir -p secrets
openssl rand -base64 32 > secrets/vault_key
openssl rand -base64 32 > secrets/history_key
sudo chown 1000:1000 secrets/*     # the container's user
sudo chmod 400 secrets/*
```

Back them up somewhere safe, apart from the database backups. (What losing each one means: see the table in the Vercel part, step 4.)

### 4. Put the reverse proxy in front

The proxy must pass the `Host` header unchanged, and set `X-Forwarded-For` to the client's address (replacing whatever the client sent), because the login's rate limit reads it. With such a proxy, keep `TRUST_PROXY=1` in `.env`.

Caddy (`/etc/caddy/Caddyfile`); Caddy does both by default:

```
permit.example.com, agents.permit.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

nginx, for each of the two `server` blocks:

```
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;   # not $proxy_add_x_forwarded_for, which keeps the client's value
    proxy_read_timeout 75s;                           # an agent's request waits up to 50 s
}
```

Without a proxy that does this, set `TRUST_PROXY=0`: the server then uses the address of each connection instead.

The app's port is published on `127.0.0.1` only (`APP_PORT`, default 8080), so nothing reaches it except through the proxy.

### 5. Start it

```sh
docker compose up -d --build
docker compose ps          # app: healthy after a few seconds
docker compose logs app    # "migrated", "static_files_loaded", "listening"
```

The app runs the database migrations when it starts, and the daily job once a day by itself. It runs as a user that is not root, on a read-only file system, with no capabilities.

Check it from outside:

```sh
curl -sS https://permit.example.com/api/health          # {"ok":true}
curl -sS -o /dev/null -w '%{http_code}\n' https://agents.permit.example.com/   # 404
```

### 6. Make a setup link and enrol your passkey

```sh
docker compose exec app node src/cli.ts setup-link alice
```

Open the printed link on your phone within 24 hours, register a passkey, then a backup one. `setup-link alice --recover` makes a link for a lost phone.

### 7. Keep it running

- **Update:** `git pull && docker compose up -d --build`. Migrations run at start.
- **Back up the database:** `docker compose exec -T db pg_dump -U tool_permit tool_permit > backup.sql`. Keep `secrets/` backed up separately: a dump without the keys cannot open the Google tokens or the call bodies.
- **Stop:** `docker compose down`. The data stays in the `pgdata` volume. (`down -v` deletes it.)

## API connections: GitHub, Vercel, Cloudflare, AWS

A connection of one of these kinds holds an API key and gives agents one tool, `<connection>__request`, which sends one request to the service with the key. No Google setup is needed for them.

1. **Make the key at the service, scoped as [keys.md](keys.md) says.** Read that guide first: what the key may do is the limit that holds. Never use a key that can reach the tool-permit deployment itself (a Vercel token whose scope includes this project, a DNS key for its host names).
2. In the app, open **Connections**, add a connection of the kind (for example `github`), and enter the key. For AWS, enter the access key id and the secret. The label you give is shown on each card. The key is not shown again; to change it, enter a new one, and calls approved under the old key will fail.
3. Look at the connection's rules. Each kind comes with rules that deny the calls known to create a credential or read stored secrets. With no other rule, every request waits for your approval.
4. Add rules for what may run without you. A rule has an action and patterns for the method, host, path, query, headers and body, and a pattern must match the whole value. For example: allow, method `GET`, path `/repos/me/site/(issues|pulls)(/[0-9]+)?`. An allow rule is given to everyone who can steer the agent.
5. Give the connection to an agent on **Agents**.

What these connections cannot do yet: follow a redirect (so no downloads of logs or archives from GitHub), send a body that is not JSON or a form (so no S3 or Route 53 writes), or reach AWS hosts other than `<service>.<region>.amazonaws.com` and the global `iam`, `sts`, `route53`, `cloudfront` and `organizations`.

## Connecting agents

1. In the app, open **Agents**, add one (for example `laptop-claude`), and copy its key (`tpk_...`). It is shown once.
2. Give it a connection on the same page, after making one under **Connections** (Gmail, or an API connection).
3. Register the server with the agent, as below. The address is `<MCP_ORIGIN>/mcp/<profile>`, for example `https://agents.permit.example.com/mcp/alice`.

Name it something other than `tool-permit` (for example `permit`), so it does not clash with an older tool-permit server that may already be registered under that name.

**Claude Code:**

```sh
read -rs TP_KEY
claude mcp add --transport http permit https://agents.permit.example.com/mcp/alice \
  --header "Authorization: Bearer $TP_KEY"
unset TP_KEY
```

Add `--scope user` to have it in every project. Claude Code keeps the key in its own settings file (`~/.claude.json`).

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.permit]
url = "https://agents.permit.example.com/mcp/alice"
bearer_token_env_var = "PERMIT_AGENT_KEY"
```

and set `PERMIT_AGENT_KEY` to the key in the environment that Codex starts from (for example in your shell profile, or a secrets manager). Codex stops a tool call after 60 seconds by default (`tool_timeout_sec`); the server answers within 45, so the default fits. Do not lower it below about 50.

**What the agent sees.** A call that needs your approval waits up to 45 seconds. If you approve in time, the agent gets the result. If not, it gets a receipt that says the call is waiting and has not run, and calls `check_call` later to get the outcome; it must not call the tool again, which would make a second request.
