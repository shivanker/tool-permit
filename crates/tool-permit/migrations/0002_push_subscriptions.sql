-- One row for each device where the owner turned on notifications. The
-- browser gives the endpoint and the keys (base64url) in PushManager.subscribe.
CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_ms INTEGER NOT NULL
);
