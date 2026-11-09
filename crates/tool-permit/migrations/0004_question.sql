-- What the tool server asked before the agent sent this call: the JSON text of
-- its inputRequests, when tool-permit saw the question. NULL if nothing
-- matches.
ALTER TABLE requests ADD COLUMN question TEXT;
