-- The rule of the policy that decided the request, when no owner did, for
-- example agents.builder-vm-claude."tools/call" = "allow". NULL for a request
-- that the owner decided.
ALTER TABLE requests ADD COLUMN rule TEXT;
