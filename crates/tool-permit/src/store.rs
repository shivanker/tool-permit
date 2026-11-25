//! Saves requests in SQLite, so the history survives a restart.
//!
//! The queue sends a copy of each changed request to a journal channel. One
//! task reads the channel and saves the requests in order. A failed write is
//! logged; it never changes a decision.

use std::path::Path;
use std::str::FromStr;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, bail};
use serde::{Deserialize, Serialize};
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteRow, SqliteSynchronous,
};
use sqlx::{Row, SqlitePool};
use tokio::sync::mpsc;
use tracing::{error, info};

use crate::queue::{Call, Correlation, Queue, Request, RequestId, Status};

/// A device that gets push notifications, as the browser describes it in
/// `PushManager.subscribe`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Subscription {
    pub endpoint: String,
    pub keys: SubscriptionKeys,
}

/// The keys of a push subscription, in base64url.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubscriptionKeys {
    pub p256dh: String,
    pub auth: String,
}

/// Creates the file at `path` if it is missing, and makes it readable and
/// writable by its owner only.
fn make_private(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

/// How far request IDs jump at each restart. It is far more requests than one
/// run can create, given the limit on new requests in the queue.
const ID_GAP_AFTER_RESTART: u64 = 1_000_000;

/// The request history in SQLite. Clones share the same connections.
#[derive(Clone)]
pub struct Store {
    pool: SqlitePool,
}

impl Store {
    /// Opens the database at `path`. Creates it if it is missing, and
    /// updates its tables.
    ///
    /// The history holds every argument and result in plaintext, so the file
    /// is readable by its owner only. SQLite gives its WAL and shared-memory
    /// files the same permissions.
    pub async fn open(path: &Path) -> anyhow::Result<Self> {
        make_private(path)
            .with_context(|| format!("cannot make the database {} private", path.display()))?;
        let options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .busy_timeout(Duration::from_secs(5));
        let pool = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(options)
            .await
            .with_context(|| format!("cannot open the database {}", path.display()))?;
        Self::migrate(pool).await
    }

    /// A database in memory, for tests.
    pub async fn in_memory() -> anyhow::Result<Self> {
        // Each connection to :memory: has its own database, so use one.
        let options = SqliteConnectOptions::from_str("sqlite::memory:")?;
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await?;
        Self::migrate(pool).await
    }

    async fn migrate(pool: SqlitePool) -> anyhow::Result<Self> {
        sqlx::migrate!()
            .run(&pool)
            .await
            .context("cannot update the database tables")?;
        Ok(Self { pool })
    }

    /// Starts a queue that saves each change in this store.
    ///
    /// Calls that were pending when tool-permit last stopped ended with the
    /// old process, so their requests become abandoned.
    pub async fn start_queue(&self, max_wait: Duration) -> anyhow::Result<Queue> {
        let abandoned = sqlx::query(
            "UPDATE requests SET status = 'abandoned', finished_ms = ? WHERE status = 'pending'",
        )
        .bind(millis(SystemTime::now()))
        .execute(&self.pool)
        .await?
        .rows_affected();
        if abandoned > 0 {
            info!(
                abandoned,
                "requests that were pending at the last stop are abandoned"
            );
        }
        let last_id: Option<i64> = sqlx::query_scalar("SELECT MAX(id) FROM requests")
            .fetch_one(&self.pool)
            .await?;
        // The journal is asynchronous, so the last requests before a crash may
        // not be saved, and a phone can still show them. Jump far ahead, so
        // that an old card can never approve a new request.
        let last_id = match last_id {
            Some(id) => u64::try_from(id)? + ID_GAP_AFTER_RESTART,
            None => 0,
        };

        let (journal, changes) = mpsc::unbounded_channel();
        tokio::spawn(self.clone().write(changes));
        Ok(Queue::with_journal(max_wait, last_id, journal))
    }

    /// Saves each changed request, in order, until the queue is gone.
    async fn write(self, mut changes: mpsc::UnboundedReceiver<Request>) {
        while let Some(request) = changes.recv().await {
            if let Err(e) = self.save(&request).await {
                error!(id = %request.id, error = %e, "cannot save a request");
            }
        }
    }

    /// Inserts the request, or updates its status and result.
    pub async fn save(&self, request: &Request) -> anyhow::Result<()> {
        let call = &request.call;
        let correlation = call.correlation.as_ref();
        sqlx::query(
            "INSERT INTO requests
                 (id, created_ms, agent, server, action, session, started,
                  status, reason, finished_ms, result, rule, question)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (id) DO UPDATE SET
                 status = excluded.status,
                 reason = excluded.reason,
                 finished_ms = excluded.finished_ms,
                 result = excluded.result",
        )
        .bind(i64::try_from(request.id.0)?)
        .bind(millis(request.created))
        .bind(call.agent.as_deref())
        .bind(call.server.as_deref())
        .bind(serde_json::to_string(&call.action)?)
        .bind(correlation.and_then(|c| c.session.as_deref()))
        .bind(correlation.map(|c| c.started.as_str()))
        .bind(request.status.name())
        .bind(request.status.reason())
        .bind(request.finished.map(millis))
        .bind(request.result.as_deref())
        // The rule and the question are set when the request is created, and
        // never change.
        .bind(request.rule.as_deref())
        .bind(call.question.as_deref())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn get(&self, id: RequestId) -> anyhow::Result<Option<Request>> {
        let row = sqlx::query("SELECT * FROM requests WHERE id = ?")
            .bind(i64::try_from(id.0)?)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(from_row).transpose()
    }

    /// Adds a device for push notifications, or updates its keys.
    pub async fn add_subscription(&self, subscription: &Subscription) -> anyhow::Result<()> {
        sqlx::query(
            "INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_ms)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth",
        )
        .bind(&subscription.endpoint)
        .bind(&subscription.keys.p256dh)
        .bind(&subscription.keys.auth)
        .bind(millis(SystemTime::now()))
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Removes a device. Returns whether the device was there.
    pub async fn remove_subscription(&self, endpoint: &str) -> anyhow::Result<bool> {
        let removed = sqlx::query("DELETE FROM push_subscriptions WHERE endpoint = ?")
            .bind(endpoint)
            .execute(&self.pool)
            .await?
            .rows_affected();
        Ok(removed > 0)
    }

    /// The devices that get push notifications, oldest first.
    pub async fn subscriptions(&self) -> anyhow::Result<Vec<Subscription>> {
        let rows = sqlx::query(
            "SELECT endpoint, p256dh, auth FROM push_subscriptions ORDER BY created_ms, endpoint",
        )
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(|row| {
                Ok(Subscription {
                    endpoint: row.try_get("endpoint")?,
                    keys: SubscriptionKeys {
                        p256dh: row.try_get("p256dh")?,
                        auth: row.try_get("auth")?,
                    },
                })
            })
            .collect()
    }

    /// The newest requests, newest first. Returns at most `limit` requests.
    pub async fn recent(&self, limit: usize) -> anyhow::Result<Vec<Request>> {
        let rows = sqlx::query("SELECT * FROM requests ORDER BY id DESC LIMIT ?")
            .bind(i64::try_from(limit)?)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(from_row).collect()
    }
}

fn from_row(row: &SqliteRow) -> anyhow::Result<Request> {
    let id: i64 = row.try_get("id")?;
    let reason: Option<String> = row.try_get("reason")?;
    let status = match row.try_get::<String, _>("status")?.as_str() {
        "pending" => Status::Pending,
        "approved" => Status::Approved,
        "denied" => Status::Denied {
            reason: reason.unwrap_or_default(),
        },
        "expired" => Status::Expired,
        "abandoned" => Status::Abandoned,
        other => bail!("request {id} has an unknown status {other:?}"),
    };
    let action: String = row.try_get("action")?;
    let session: Option<String> = row.try_get("session")?;
    let started: Option<String> = row.try_get("started")?;
    Ok(Request {
        id: RequestId(u64::try_from(id)?),
        call: Call {
            agent: row.try_get("agent")?,
            server: row.try_get("server")?,
            action: serde_json::from_str(&action)
                .with_context(|| format!("request {id} has an unreadable action"))?,
            correlation: started.map(|started| Correlation { session, started }),
            question: row.try_get("question")?,
        },
        status,
        created: from_millis(row.try_get("created_ms")?),
        finished: row
            .try_get::<Option<i64>, _>("finished_ms")?
            .map(from_millis),
        result: row.try_get("result")?,
        rule: row.try_get("rule")?,
    })
}

fn millis(time: SystemTime) -> i64 {
    let since_epoch = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    i64::try_from(since_epoch.as_millis()).unwrap_or(i64::MAX)
}

fn from_millis(millis: i64) -> SystemTime {
    UNIX_EPOCH + Duration::from_millis(u64::try_from(millis).unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tokio::time::{sleep, timeout};

    use super::*;
    use crate::queue::{Action, Decision, Event};

    const HOUR: Duration = Duration::from_secs(3600);

    fn call(tool: &str) -> Call {
        Call {
            agent: Some("inbox-triage".into()),
            server: Some("gmail".into()),
            question: None,
            action: Action::CallTool {
                name: tool.into(),
                arguments: json!({"to": "billing@example.com", "subject": "Re: Invoice"}),
                input_responses: None,
                request_state: None,
            },
            correlation: Some(Correlation {
                session: Some("session-1".into()),
                started: format!("start-{tool}"),
            }),
        }
    }

    /// Holds a call in the queue, as the hook does. Returns its request ID.
    async fn hold(queue: &Queue, tool: &str) -> RequestId {
        let mut events = queue.subscribe();
        tokio::spawn({
            let queue = queue.clone();
            let call = call(tool);
            async move { queue.ask(call).await }
        });
        loop {
            if let Event::Created(id) = events.recv().await.unwrap() {
                return id;
            }
        }
    }

    /// Waits until the store has a version of the request that passes `check`.
    async fn saved(store: &Store, id: RequestId, check: impl Fn(&Request) -> bool) -> Request {
        timeout(Duration::from_secs(10), async {
            loop {
                if let Some(request) = store.get(id).await.unwrap()
                    && check(&request)
                {
                    return request;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the request was not saved")
    }

    #[tokio::test]
    async fn the_database_is_readable_by_its_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tool-permit.db");
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;

        let store = Store::open(&path).await.unwrap();
        let queue = store.start_queue(HOUR).await.unwrap();
        let id = hold(&queue, "send_email").await;
        saved(&store, id, |_| true).await;
        assert_eq!(mode(&path), 0o600);
        let wal = dir.path().join("tool-permit.db-wal");
        assert_eq!(mode(&wal), 0o600);
        drop((queue, store));

        // A database from an older version, readable by everyone, is made
        // private when it opens.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        Store::open(&path).await.unwrap();
        assert_eq!(mode(&path), 0o600);
    }

    #[tokio::test]
    async fn requests_survive_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tool-permit.db");
        let store = Store::open(&path).await.unwrap();
        let queue = store.start_queue(HOUR).await.unwrap();

        let id = hold(&queue, "send_email").await;
        queue.decide(id, Decision::Approve).unwrap();
        let correlation = call("send_email").correlation.unwrap();
        queue.record_result(&correlation, r#"{"content":[]}"#.into());
        let before = saved(&store, id, |request| request.result.is_some()).await;
        drop((queue, store));

        let reopened = Store::open(&path).await.unwrap();
        let after = reopened.get(id).await.unwrap().unwrap();
        assert_eq!(after.call, call("send_email"));
        assert_eq!(after.status, Status::Approved);
        assert_eq!(after.result.as_deref(), Some(r#"{"content":[]}"#));
        assert_eq!(after.created, before.created);
        assert!(after.finished.is_some());
    }

    #[tokio::test]
    async fn a_denial_keeps_its_reason() {
        let store = Store::in_memory().await.unwrap();
        let queue = store.start_queue(HOUR).await.unwrap();
        let id = hold(&queue, "delete_email").await;
        let reason = "never delete".to_owned();
        queue.decide(id, Decision::Deny { reason }).unwrap();

        let denied = saved(&store, id, |request| request.status != Status::Pending).await;
        let expected = Status::Denied {
            reason: "never delete".into(),
        };
        assert_eq!(denied.status, expected);
    }

    #[tokio::test]
    async fn a_decision_by_a_rule_keeps_its_rule() {
        let store = Store::in_memory().await.unwrap();
        let queue = store.start_queue(HOUR).await.unwrap();
        let rule = r#"agents.inbox-triage."tools/call" = "allow""#;
        let allowed = queue.record_decided(call("send_email"), Decision::Approve, rule);
        let asked = hold(&queue, "delete_email").await;
        queue.decide(asked, Decision::Approve).unwrap();

        let by_rule = saved(&store, allowed, |_| true).await;
        assert_eq!(by_rule.status, Status::Approved);
        assert_eq!(by_rule.rule.as_deref(), Some(rule));
        let by_owner = saved(&store, asked, |r| r.status == Status::Approved).await;
        assert_eq!(by_owner.rule, None);
    }

    #[tokio::test]
    async fn rows_that_an_older_version_saved_still_load() {
        let store = Store::in_memory().await.unwrap();
        // The columns that version 0.1 had, and an action without the fields
        // that came later: `input_responses`, `request_state` and `rule`.
        let old_rows = [
            (
                1,
                r#"{"kind":"call_tool","name":"send_email","arguments":{"to":"a@example.com"}}"#,
            ),
            (2, r#"{"kind":"read_resource","uri":"mem://inbox/1"}"#),
        ];
        for (id, action) in old_rows {
            sqlx::query(
                "INSERT INTO requests (id, created_ms, agent, server, action, status, finished_ms)
                 VALUES (?, 1000, 'inbox-triage', 'gmail', ?, 'approved', 2000)",
            )
            .bind(id)
            .bind(action)
            .execute(&store.pool)
            .await
            .unwrap();
        }

        let call = store.get(RequestId(1)).await.unwrap().unwrap();
        assert_eq!(
            call.call.action,
            Action::CallTool {
                name: "send_email".into(),
                arguments: json!({"to": "a@example.com"}),
                input_responses: None,
                request_state: None,
            }
        );
        assert_eq!((call.status, call.rule), (Status::Approved, None));
        assert_eq!(call.call.question, None);
        let read = store.get(RequestId(2)).await.unwrap().unwrap();
        assert!(matches!(read.call.action, Action::ReadResource { .. }));
        // The history lists them, too.
        assert_eq!(store.recent(10).await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_question_survives_the_store() {
        let store = Store::in_memory().await.unwrap();
        let queue = store.start_queue(HOUR).await.unwrap();
        let question = r#"{"q1":{"method":"elicitation/create"}}"#;
        let asked = Call {
            question: Some(question.into()),
            ..call("send_email")
        };
        let with = queue.record_decided(asked, Decision::Approve, "built-in");
        let without = queue.record_decided(call("search_emails"), Decision::Approve, "built-in");

        let with = saved(&store, with, |_| true).await;
        assert_eq!(with.call.question.as_deref(), Some(question));
        let without = saved(&store, without, |_| true).await;
        assert_eq!(without.call.question, None);
    }

    #[tokio::test]
    async fn a_retry_and_a_prompt_survive_the_store() {
        let store = Store::in_memory().await.unwrap();
        let queue = store.start_queue(HOUR).await.unwrap();
        let retry = Call {
            action: Action::GetPrompt {
                name: "summarize".into(),
                arguments: json!({"topic": "invoices"}),
                input_responses: Some(r#"{"q":{"action":"accept"}}"#.into()),
                request_state: Some("state-1".into()),
            },
            ..call("unused")
        };
        let expected = retry.action.clone();
        let id = queue.record_decided(retry, Decision::Approve, "built-in");

        let saved = saved(&store, id, |_| true).await;
        assert_eq!(saved.call.action, expected);
    }

    #[tokio::test]
    async fn a_shortened_record_survives_the_store() {
        let store = Store::in_memory().await.unwrap();
        let queue = store.start_queue(HOUR).await.unwrap();
        let big = Call {
            action: Action::CallTool {
                name: "send_email".into(),
                arguments: json!({"body": "a".repeat(100_000)}),
                input_responses: None,
                request_state: None,
            },
            ..call("unused")
        };
        let reason = String::new();
        let id = queue.record_decided(big, Decision::Deny { reason }, "built-in");

        let saved = saved(&store, id, |_| true).await;
        assert_eq!(saved.call, queue.get(id).unwrap().call);
        assert!(matches!(saved.call.action, Action::ShortenedCall { .. }));
    }

    #[tokio::test]
    async fn pending_requests_are_abandoned_at_the_next_start() {
        let store = Store::in_memory().await.unwrap();
        let queue = store.start_queue(HOUR).await.unwrap();
        let id = hold(&queue, "send_email").await;
        saved(&store, id, |request| request.status == Status::Pending).await;

        let restarted = store.start_queue(HOUR).await.unwrap();
        let abandoned = store.get(id).await.unwrap().unwrap();
        assert_eq!(abandoned.status, Status::Abandoned);
        assert!(abandoned.finished.is_some());

        // New requests jump past the saved IDs, and past any request that
        // was never saved.
        let next = hold(&restarted, "search_emails").await;
        assert_eq!(next, RequestId(id.0 + ID_GAP_AFTER_RESTART + 1));
    }

    fn subscription(endpoint: &str, auth: &str) -> Subscription {
        Subscription {
            endpoint: endpoint.into(),
            keys: SubscriptionKeys {
                p256dh: "BPublicKey".into(),
                auth: auth.into(),
            },
        }
    }

    #[tokio::test]
    async fn subscriptions_are_added_updated_and_removed() {
        let store = Store::in_memory().await.unwrap();
        let phone = subscription("https://push.example/phone", "auth-1");
        let laptop = subscription("https://push.example/laptop", "auth-2");
        store.add_subscription(&phone).await.unwrap();
        store.add_subscription(&laptop).await.unwrap();

        // The same device again, with new keys: update, do not add.
        let renewed = subscription("https://push.example/phone", "auth-3");
        store.add_subscription(&renewed).await.unwrap();
        let mut saved = store.subscriptions().await.unwrap();
        saved.sort_by(|a, b| a.endpoint.cmp(&b.endpoint));
        assert_eq!(saved, [laptop.clone(), renewed]);

        assert!(store.remove_subscription(&phone.endpoint).await.unwrap());
        assert!(!store.remove_subscription(&phone.endpoint).await.unwrap());
        assert_eq!(store.subscriptions().await.unwrap(), [laptop]);
    }

    #[tokio::test]
    async fn recent_lists_the_newest_first() {
        let store = Store::in_memory().await.unwrap();
        let queue = store.start_queue(HOUR).await.unwrap();
        let mut ids = Vec::new();
        for tool in ["search_emails", "send_email", "delete_email"] {
            ids.push(hold(&queue, tool).await);
        }
        saved(&store, ids[2], |_| true).await;

        let recent: Vec<_> = store
            .recent(2)
            .await
            .unwrap()
            .iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(recent, [ids[2], ids[1]]);
    }
}
