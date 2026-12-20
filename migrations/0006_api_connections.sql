-- API connections (M2): four kinds of connection that use a stored key, and
-- rules with patterns. See docs/design.md, "API connections (M2)".

ALTER TABLE connections DROP CONSTRAINT connections_kind_check;
ALTER TABLE connections ADD CONSTRAINT connections_kind_check
  CHECK (kind IN ('gmail', 'github', 'vercel', 'cloudflare', 'aws'));

ALTER TABLE secrets DROP CONSTRAINT secrets_kind_check;
ALTER TABLE secrets ADD CONSTRAINT secrets_kind_check CHECK (kind IN ('oauth_tokens', 'api_key'));

-- `match` holds RE2 patterns for parts of a request: { method?, host?, path?,
-- query?, headers?, body? }. src/core/patterns.ts checks and matches them.
-- `note` is for the owner.
ALTER TABLE rules
  ADD COLUMN match jsonb CHECK (jsonb_typeof(match) = 'object'),
  ADD COLUMN note  text CHECK (char_length(note) <= 200),
  ADD CONSTRAINT rules_match_needs_tool CHECK (match IS NULL OR (connection_id IS NOT NULL AND tool IS NOT NULL));

-- One rule per combination holds only for rules without patterns.
ALTER TABLE rules DROP CONSTRAINT rules_profile_agent_id_connection_id_tool_key;
CREATE UNIQUE INDEX rules_one_per_combination ON rules (profile, agent_id, connection_id, tool)
  NULLS NOT DISTINCT WHERE match IS NULL;
