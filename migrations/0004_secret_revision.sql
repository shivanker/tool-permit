-- A revision for a connection's stored tokens. Every write adds one: a new
-- sign-in and a saved refresh. A run remembers the revision it read; a
-- refresh is saved, and a refused refresh marks the connection
-- needs_reauth, only if the stored tokens are still that revision. So two
-- calls that refresh at once cannot undo each other's work, and one that
-- Google refused (because the other already used the refresh token) reads
-- the newer tokens instead of disabling working credentials. See
-- src/execute/vault.ts.
ALTER TABLE secrets ADD COLUMN revision integer NOT NULL DEFAULT 1;
