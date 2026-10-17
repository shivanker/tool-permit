-- One row for each call that tool-permit held. Times are milliseconds since
-- the Unix epoch.
CREATE TABLE requests (
    id INTEGER PRIMARY KEY,
    created_ms INTEGER NOT NULL,
    agent TEXT,
    server TEXT,
    -- The action as JSON, for example
    -- {"kind": "call_tool", "name": "send_email", "arguments": {...}}.
    action TEXT NOT NULL,
    session TEXT,
    started TEXT,
    -- pending, approved, denied, expired or abandoned.
    status TEXT NOT NULL,
    -- The owner's reason for a denial.
    reason TEXT,
    finished_ms INTEGER,
    -- The tool result as raw JSON.
    result TEXT
);
