-- Setup tickets: the short-lived stand-in for a setup token during one
-- enrolment (src/decide/auth.ts, POST /api/auth/setup/start).
--
-- The passkey plugin carries its `context` in a URL query and stores it in
-- the `verification` table as it is. So the setup token itself never goes
-- there: the page trades it for a ticket that works for 5 minutes and only
-- together with a nonce cookie that was set on the same browser. Only the
-- SHA-256 of the ticket and of the nonce are stored here.

CREATE TABLE setup_tickets (
  ticket_hash bytea PRIMARY KEY,
  -- The token the ticket was made from. The token is checked again (unused,
  -- unexpired) every time the ticket is used. Deleting the token deletes its
  -- tickets.
  token_hash  bytea NOT NULL REFERENCES setup_tokens (token_hash) ON DELETE CASCADE,
  profile     text NOT NULL REFERENCES profiles (name),
  nonce_hash  bytea NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX setup_tickets_token_hash_idx ON setup_tickets (token_hash);
CREATE INDEX setup_tickets_expires_at_idx ON setup_tickets (expires_at);
