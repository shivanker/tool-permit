-- Retire every setup token that exists when this runs. Runs once, like
-- every migration.
--
-- Before setup tickets (0003), the setup page handed the setup token itself
-- to the passkey registration as `context`. The passkey plugin carries
-- `context` in the URL of the options request, so such a token may be in a
-- request log (the host's, a proxy's), and it stored `context` as it is in
-- `verification.value`. An unused token copied from either place would
-- still enrol a passkey, or, with a recovery token, take the profile over.
--
-- So every unused token is marked used, whenever it was made (a token made
-- after 0003 cannot be told apart, and it costs only a new link), the
-- tickets go with them, and every row of `verification` is deleted. Those
-- rows are only passkey challenges that live 5 minutes; a ceremony in
-- progress fails once and the owner starts it again.
--
-- A setup link that is needed after this deployment must be made after this
-- migration has run: `node src/cli.ts setup-link <profile> [--recover]`.

UPDATE setup_tokens SET used_at = clock_timestamp() WHERE used_at IS NULL;
DELETE FROM setup_tickets;
DELETE FROM verification;
