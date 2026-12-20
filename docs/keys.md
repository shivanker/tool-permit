# Scoping the keys you store in tool-permit

tool-permit holds an API key for a service and lets an agent send requests with it. The agent never sees the key. This guide is about the other half: what the key itself may do, which you decide where you create it.

## What tool-permit does, and what it cannot do

- **It keeps the key away from the agent.** The key goes to the service's own hosts and nowhere else.
- **It asks you before a request is sent,** unless one of your rules allows or denies it.
- **It cannot stop a request you allowed from creating a new credential.** Most APIs can mint tokens, add SSH keys or hand out stored secrets. If the stored key may do that and a rule or an approval lets the request through, the agent ends up with a credential of its own, outside tool-permit.
- **It ships with rules that deny the calls known to do this.** They are a list of known calls, not a proof. You can see, change and delete them under the connection.

So the limit that holds is the scope of the key. Give each key the least it needs, and treat the rules as a second line.

## For every service

- **Make a key for tool-permit alone.** Do not reuse one that something else holds, so that you can revoke it without breaking anything.
- **Give it an expiry** where the service offers one, and put the date in your calendar.
- **Leave out anything that manages credentials:** creating tokens or keys, changing members or roles, reading stored secrets.
- **Leave out anything that runs code with other secrets:** CI workflows, serverless functions and deployments usually run with secrets the key itself cannot read.
- **Prefer a separate account, team or project** that holds only what agents may touch. Most services scope a key to a container far better than to single actions.
- **Never store a key that can reach tool-permit itself.** See the last section.

## GitHub

Use a **fine-grained personal access token**, not a classic one. A classic token's scopes are broad (`repo` is every repository you can reach).

- **Resource owner and repositories:** pick the owner, then "Only select repositories".
- **Permissions:** start with read on what the agent needs (Contents, Issues, Pull requests, Actions, Metadata). Add write one permission at a time.
- **Do not grant:**
  - **Administration.** It covers deploy keys, runner registration tokens, repository settings and deletion.
  - **Git SSH keys, GPG keys, SSH signing keys** (account permissions). A key added to your account can push as you.
  - **Secrets, Variables, Environments.** They change what CI runs with.
  - **Workflows.** A changed workflow runs with the repository's secrets.
  - **Webhooks.** A webhook sends the repository's events to any address.
- **Contents: write** lets the agent change code that CI runs. On a repository whose CI has secrets, that is access to those secrets. Grant it only where that is acceptable, or protect the branches that CI trusts.
- **Expiry:** set one. An organisation can also require approval of fine-grained tokens.

## Vercel

A Vercel token has no permissions to choose: it can do everything in its scope, including reading environment variables and deploying.

- **Scope the token to one team** (or one project, where your plan offers it), never to the full account. A token scoped to a team or a project cannot create other tokens.
- **Put what agents may touch in a team of its own,** with nothing else in it. Whatever shares the scope is open to the token: its environment variables, its domains, its deployments.
- **Set an expiry.**
- **Keep the shipped rules** that deny reading environment variables unless you know what every project in scope stores there.

## Cloudflare

Use an **API token**, never the Global API Key.

- **Permissions:** pick single permission groups, for example Zone, DNS, Edit. Prefer Read.
- **Resources:** name the zones and accounts. Do not include all zones.
- **TTL:** set an end date.
- **Do not grant:**
  - **API Tokens: Edit** (user or account). It creates tokens.
  - **Access: Service Tokens** and **Cloudflare Tunnel: Edit.** They hand out credentials for your private network.
  - **Workers Scripts: Edit** unless deploying code is the point. A Worker runs with the secrets bound to it.
- **Client IP filtering** does not fit a tool-permit that runs on Vercel, which has no fixed outbound address on the Hobby plan.

## AWS

Create an **IAM user for tool-permit alone**, with an access key and a policy you wrote.

- **Policy:** list the actions and the resources. No `*` for actions. Start from the read-only managed policy of each service you need (for example `AmazonEC2ReadOnlyAccess`), not from `ReadOnlyAccess`, which also reads the contents of buckets and more.
- **Do not allow:**
  - `iam:*` writes and `sts:AssumeRole*`. They create credentials and move to other roles.
  - `iam:PassRole` together with anything that runs code (Lambda, ECS, EC2). That is a way to a stronger role.
  - `secretsmanager:GetSecretValue`, `ssm:GetParameter*` on secure parameters, `kms:Decrypt`, unless that is the point.
  - `ec2:CreateKeyPair`, `ec2:GetPasswordData`.
- **Add a permissions boundary** to the user, so that a mistake in the policy cannot go beyond it.
- **Access keys do not expire.** Rotate them, and delete the user when you stop using tool-permit with it.
- tool-permit reaches a service by its regional host name, `<service>.<region>.amazonaws.com`, so the agent names the region with each request. A policy can limit regions with `aws:RequestedRegion`.

## Rules

- **With no rule, every request waits for you.** That is the safe state.
- **An allow rule is given to everyone who can steer the agent.** For an agent in a group chat that is every member, and every text the agent reads. Allow only what you would let any of them do without asking.
- **What an allowed read returns goes to the agent,** and from there to its model provider and to wherever it posts. Allow a read only if you would post its result there yourself.
- **A pattern must match the whole value.** `/repos/me/site/issues` matches only that path; `/repos/me/site/issues(/[0-9]+)?` also matches one issue. Check a new rule with a request you expect it to refuse.
- **`POST /graphql` is every operation the key can do.** A rule sees its body as one line of JSON with sorted keys; allow it only with a pattern on the body, or not at all.
- **Keep the shipped deny rules** unless you have a reason. If you change one, narrow it.

## Keys that can take over tool-permit

Some keys reach the machine tool-permit runs on. With one of them an agent that gets a request through can replace tool-permit's code or read its secrets, and then every stored key is lost. tool-permit cannot detect this.

- **A Vercel token whose scope includes the tool-permit project.** It can deploy to it and read its environment, which holds the vault key.
- **A key that can read or change the database** tool-permit uses.
- **A DNS key for the zone of tool-permit's host names.** It can point them elsewhere.
- **A GitHub token with write access to the repository tool-permit is deployed from,** if a push deploys.

Run tool-permit under an account that no stored key can reach. The same holds for logins on the machines your agents run on: a machine with a Vercel CLI login that can deploy to tool-permit gives every agent on it the same power.
