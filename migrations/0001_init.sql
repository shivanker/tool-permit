-- tool-permit v2: the first migration. The design is in docs/design.md.
--
-- Every table except `profiles` has a `profile` column, and every query
-- filters by it. The foreign keys carry the profile too, so a row cannot
-- point at another profile's agent or connection.
--
-- Defaults use clock_timestamp(), the time now, not now(), which is the time
-- the transaction started.

CREATE TABLE profiles (
  name           text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9-]{0,31}$'),
  display_name   text NOT NULL,
  -- Every change to an agent, a grant, a rule or a connection of the profile
  -- adds one, in the same transaction. The claim of a call locks this row, so
  -- such a change and a claim never overlap.
  policy_version bigint NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE agents (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile    text NOT NULL REFERENCES profiles (name),
  name       text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  -- SHA-256 of the agent key. The key itself is never stored.
  key_hash   bytea NOT NULL UNIQUE,
  disabled   boolean NOT NULL DEFAULT false,
  -- The request budget: `tokens` as of `tokens_at`.
  tokens     double precision NOT NULL DEFAULT 60,
  tokens_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (profile, name),
  UNIQUE (profile, id)
);

CREATE TABLE connections (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile          text NOT NULL REFERENCES profiles (name),
  -- No underscore, so `<connection>__<tool>` splits in one way only.
  name             text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
  kind             text NOT NULL CHECK (kind IN ('gmail')),
  url              text NOT NULL,
  status           text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'connected', 'needs_reauth')),
  -- Google's permanent id of the account. Once set it never changes.
  account_sub      text,
  -- The account's address, for display.
  account          text,
  -- Adds one at each sign-in. Stored tokens carry the generation they belong to.
  generation       integer NOT NULL DEFAULT 0,
  -- The tool server's tool list as last fetched: [{ name, hash, definition }].
  tools            jsonb NOT NULL DEFAULT '[]'::jsonb,
  tools_fetched_at timestamptz,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (profile, name),
  UNIQUE (profile, id)
);

-- Sealed with the vault key. Only src/execute/vault.ts reads or writes this table.
CREATE TABLE secrets (
  connection_id uuid NOT NULL,
  profile       text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('oauth_tokens')),
  generation    integer NOT NULL,
  sealed        bytea NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (connection_id, kind),
  FOREIGN KEY (profile, connection_id) REFERENCES connections (profile, id) ON DELETE CASCADE
);

-- A sign-in at the tool server's OAuth server that has started and not finished.
CREATE TABLE oauth_flows (
  state_hash    bytea PRIMARY KEY,
  profile       text NOT NULL,
  connection_id uuid NOT NULL,
  -- SHA-256 of the id of the owner session that started the sign-in.
  session_hash  bytea NOT NULL,
  -- The PKCE verifier and the discovery state, sealed with the vault key.
  sealed        bytea NOT NULL,
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (profile, connection_id) REFERENCES connections (profile, id) ON DELETE CASCADE
);

CREATE TABLE grants (
  profile       text NOT NULL,
  agent_id      uuid NOT NULL,
  connection_id uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (agent_id, connection_id),
  FOREIGN KEY (profile, agent_id) REFERENCES agents (profile, id),
  FOREIGN KEY (profile, connection_id) REFERENCES connections (profile, id) ON DELETE CASCADE
);

-- A null field matches anything. A tool needs a connection, because a tool
-- name means something only on one connection.
CREATE TABLE rules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile       text NOT NULL REFERENCES profiles (name),
  agent_id      uuid,
  connection_id uuid,
  tool          text,
  action        text NOT NULL CHECK (action IN ('allow', 'ask', 'deny')),
  created_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (tool IS NULL OR connection_id IS NOT NULL),
  UNIQUE NULLS NOT DISTINCT (profile, agent_id, connection_id, tool),
  FOREIGN KEY (profile, agent_id) REFERENCES agents (profile, id),
  FOREIGN KEY (profile, connection_id) REFERENCES connections (profile, id) ON DELETE CASCADE
);

-- One row per tool call that an agent made. The state machine is in
-- docs/design.md, and every change of `status` is in src/core/calls.ts.
CREATE TABLE calls (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile             text NOT NULL REFERENCES profiles (name),
  agent_id            uuid NOT NULL,
  -- Null after the connection was deleted.
  connection_id       uuid,
  -- As they were when the call was made. History shows these, and the claim
  -- compares the connection's current url and account with them.
  agent_name          text NOT NULL,
  connection_name     text NOT NULL,
  connection_url      text NOT NULL,
  account_sub         text NOT NULL,
  account             text,
  tool                text NOT NULL,
  -- The hash of the tool server's definition of the tool when the call was made.
  tool_hash           bytea NOT NULL,
  -- The exact arguments as JSON text, sealed with the history key. Null for a
  -- call that a rule denied, and after pruning.
  args_sealed         bytea,
  args_hash           bytea NOT NULL,
  args_bytes          integer NOT NULL CHECK (args_bytes >= 0),
  binding_hash        bytea NOT NULL,
  -- What the rule said when the call was made.
  rule_action         text NOT NULL CHECK (rule_action IN ('allow', 'ask', 'deny')),
  status              text NOT NULL CHECK (status IN (
                        'pending', 'approved', 'running', 'needs_confirmation',
                        'succeeded', 'failed', 'denied', 'expired', 'unknown')),
  decision            text CHECK (decision IN ('approve', 'deny')),
  decided_by          text CHECK (decided_by IN ('owner', 'rule')),
  decided_at          timestamptz,
  deny_reason         text,
  -- The binding hash that the owner's screen showed at the approval.
  approved_hash       bytea,
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at          timestamptz NOT NULL,
  -- An agent's request is held until then.
  waiting_until       timestamptz,
  run_token           uuid,
  lease_until         timestamptz,
  -- Set immediately before a request goes to the tool server.
  dispatched_at       timestamptz,
  -- How many times the tool server asked for a confirmation.
  rounds              integer NOT NULL DEFAULT 0,
  confirmation_id     uuid,
  -- The tool server's form and its requestState, sealed with the history key.
  confirmation_sealed bytea,
  result_sealed       bytea,
  result_expires_at   timestamptz,
  -- A short reason for `failed` and `unknown`. Never arguments or results.
  error               text,
  finished_at         timestamptz,
  FOREIGN KEY (profile, agent_id) REFERENCES agents (profile, id),
  FOREIGN KEY (profile, connection_id) REFERENCES connections (profile, id) ON DELETE SET NULL (connection_id)
);

CREATE INDEX calls_open_by_profile ON calls (profile, created_at)
  WHERE status IN ('pending', 'approved', 'running', 'needs_confirmation');
CREATE INDEX calls_open_by_agent ON calls (agent_id)
  WHERE status IN ('pending', 'approved', 'running', 'needs_confirmation');
CREATE INDEX calls_by_profile ON calls (profile, created_at DESC, id);

-- A tool whose definition at the tool server changed.
CREATE TABLE tool_changes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile         text NOT NULL,
  connection_id   uuid NOT NULL,
  tool            text NOT NULL,
  -- Null if the tool is new, or gone.
  old_hash        bytea,
  new_hash        bytea,
  seen_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  acknowledged_at timestamptz,
  FOREIGN KEY (profile, connection_id) REFERENCES connections (profile, id) ON DELETE CASCADE
);

CREATE TABLE push_subscriptions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile    text NOT NULL REFERENCES profiles (name),
  endpoint   text NOT NULL UNIQUE,
  p256dh     text NOT NULL,
  auth       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- One-time links that let a person register a passkey for a profile.
CREATE TABLE setup_tokens (
  token_hash bytea PRIMARY KEY,
  profile    text NOT NULL REFERENCES profiles (name),
  -- A recovery token works for a profile that has a passkey already.
  recover    boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
