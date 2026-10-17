//! The approval queue: pending requests, the owner's decisions, and tool results.
//!
//! For now the queue keeps everything in memory, and loses it on restart.
//! SQLite storage comes next.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime};

use serde_json::Value;
use tokio::sync::{broadcast, oneshot};
use tracing::{info, warn};

/// Identifies one request in the queue.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct RequestId(pub u64);

impl fmt::Display for RequestId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

/// One call that an agent made through the gateway.
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
    /// The agent name, from the metadata of the agent's API key.
    pub agent: Option<String>,
    /// The upstream server (the agentgateway target) that receives the call.
    pub server: Option<String>,
    pub action: Action,
    /// Connects the tool result to this call. See [`Correlation`].
    pub correlation: Option<Correlation>,
}

/// What the call does.
#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    /// An MCP `tools/call`.
    CallTool { name: String, arguments: Value },
    /// An MCP `resources/read`.
    ReadResource { uri: String },
}

/// The values that connect a tool result to its call. agentgateway sends
/// them in the request phase and in the response phase.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Correlation {
    /// The MCP session ID. Clients that use MCP 2026-07-28 or later have no
    /// session, so this can be `None`.
    pub session: Option<String>,
    /// The start time of the HTTP request that carries the call.
    pub started: String,
}

/// The owner's decision on a pending request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    Approve,
    Deny { reason: String },
}

/// The state of a request. A request starts as `Pending` and changes state
/// only once; after that, its status is final.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Status {
    Pending,
    Approved,
    Denied {
        reason: String,
    },
    /// Nobody decided within the maximum wait.
    Expired,
    /// The gateway cancelled the call before a decision.
    Abandoned,
}

impl Status {
    /// The status as one word: `pending`, `approved`, `denied`, `expired` or
    /// `abandoned`.
    pub fn name(&self) -> &'static str {
        match self {
            Status::Pending => "pending",
            Status::Approved => "approved",
            Status::Denied { .. } => "denied",
            Status::Expired => "expired",
            Status::Abandoned => "abandoned",
        }
    }

    /// The owner's reason, for a denial.
    pub fn reason(&self) -> Option<&str> {
        match self {
            Status::Denied { reason } => Some(reason),
            _ => None,
        }
    }
}

impl From<Decision> for Status {
    fn from(decision: Decision) -> Self {
        match decision {
            Decision::Approve => Status::Approved,
            Decision::Deny { reason } => Status::Denied { reason },
        }
    }
}

#[derive(Clone, Debug)]
pub struct Request {
    pub id: RequestId,
    pub call: Call,
    pub status: Status,
    /// When the call reached tool-permit.
    pub created: SystemTime,
    /// When the request got its final status.
    pub finished: Option<SystemTime>,
    /// The tool result as raw JSON, after the tool ran.
    pub result: Option<String>,
}

/// A change in the queue. Later, server-sent events and Web Push will
/// subscribe to these.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    Created(RequestId),
    Finished(RequestId),
    ResultRecorded(RequestId),
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum DecideError {
    #[error("no request with ID {0}")]
    NotFound(RequestId),
    #[error("request {id} already has a final status: {status:?}")]
    AlreadyFinal { id: RequestId, status: Status },
}

/// The approval queue. Clones share the same queue.
#[derive(Clone)]
pub struct Queue {
    inner: Arc<Inner>,
}

struct Inner {
    max_wait: Duration,
    state: Mutex<State>,
    events: broadcast::Sender<Event>,
}

#[derive(Default)]
struct State {
    next_id: u64,
    requests: BTreeMap<RequestId, Request>,
    /// Wakes the `ask` call of each pending request.
    waiters: HashMap<RequestId, oneshot::Sender<()>>,
    /// Finds the request for a tool result.
    by_correlation: HashMap<Correlation, RequestId>,
}

impl Queue {
    pub fn new(max_wait: Duration) -> Self {
        let (events, _) = broadcast::channel(256);
        Self {
            inner: Arc::new(Inner {
                max_wait,
                state: Mutex::default(),
                events,
            }),
        }
    }

    /// How long a call waits for a decision before it expires.
    pub fn max_wait(&self) -> Duration {
        self.inner.max_wait
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.inner.events.subscribe()
    }

    pub fn get(&self, id: RequestId) -> Option<Request> {
        self.state().requests.get(&id).cloned()
    }

    /// The newest requests in any status, newest first. Returns at most
    /// `limit` requests.
    pub fn recent(&self, limit: usize) -> Vec<Request> {
        let state = self.state();
        state.requests.values().rev().take(limit).cloned().collect()
    }

    /// The pending requests, oldest first.
    pub fn pending(&self) -> Vec<Request> {
        self.state()
            .requests
            .values()
            .filter(|request| request.status == Status::Pending)
            .cloned()
            .collect()
    }

    /// Adds the call as a pending request, then waits for the owner's
    /// decision or for the maximum wait. Returns the final status:
    /// `Approved`, `Denied` or `Expired`.
    ///
    /// If the caller drops the future first (the gateway cancelled the gRPC
    /// call), the request becomes `Abandoned`.
    pub async fn ask(&self, call: Call) -> Status {
        let (id, decided) = self.create(call);
        let _abandon = AbandonOnDrop { queue: self, id };

        let _ = tokio::time::timeout(self.inner.max_wait, decided).await;

        // A decision and the timeout can occur at the same time. Only the
        // first change applies, so the status in the queue is the truth.
        match self.finish(id, Status::Expired) {
            Ok(()) => Status::Expired,
            Err(DecideError::AlreadyFinal { status, .. }) => status,
            // Not possible: the queue never removes a request. Fail closed.
            Err(DecideError::NotFound(_)) => Status::Expired,
        }
    }

    /// Records the owner's decision. A decision is final, so this fails if
    /// the request is not pending.
    pub fn decide(&self, id: RequestId, decision: Decision) -> Result<(), DecideError> {
        self.finish(id, decision.into())
    }

    /// Stores the tool result for the call with this correlation. Returns the
    /// request ID, or `None` if no call matches.
    pub fn record_result(&self, correlation: &Correlation, result: String) -> Option<RequestId> {
        let mut state = self.state();
        let id = state.by_correlation.remove(correlation)?;
        let request = state.requests.get_mut(&id)?;
        if request.status != Status::Approved {
            warn!(%id, status = ?request.status, "a tool result arrived for a call that is not approved");
        }
        request.result = Some(result);
        let _ = self.inner.events.send(Event::ResultRecorded(id));
        Some(id)
    }

    fn create(&self, call: Call) -> (RequestId, oneshot::Receiver<()>) {
        let (wake, decided) = oneshot::channel();
        let mut state = self.state();
        state.next_id += 1;
        let id = RequestId(state.next_id);
        info!(%id, agent = ?call.agent, action = ?call.action, "call is waiting for approval");
        if let Some(correlation) = &call.correlation {
            state.by_correlation.insert(correlation.clone(), id);
        }
        state.requests.insert(
            id,
            Request {
                id,
                call,
                status: Status::Pending,
                created: SystemTime::now(),
                finished: None,
                result: None,
            },
        );
        state.waiters.insert(id, wake);
        // Send while the lock is held, so subscribers see events in the same
        // order as the changes. A send fails only when nobody subscribes.
        let _ = self.inner.events.send(Event::Created(id));
        (id, decided)
    }

    /// Gives a pending request its final status, and wakes its `ask` call.
    fn finish(&self, id: RequestId, status: Status) -> Result<(), DecideError> {
        let mut state = self.state();
        let request = state
            .requests
            .get_mut(&id)
            .ok_or(DecideError::NotFound(id))?;
        if request.status != Status::Pending {
            return Err(DecideError::AlreadyFinal {
                id,
                status: request.status.clone(),
            });
        }
        info!(%id, ?status, "request is final");
        request.status = status;
        request.finished = Some(SystemTime::now());
        if let Some(wake) = state.waiters.remove(&id) {
            let _ = wake.send(()); // The `ask` call is gone if the request was abandoned.
        }
        let _ = self.inner.events.send(Event::Finished(id));
        Ok(())
    }

    fn state(&self) -> MutexGuard<'_, State> {
        // The state stays consistent if a thread panics, because no code
        // panics while it holds the lock. So ignore the poison flag.
        self.inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

/// Marks the request as abandoned if `ask` stops before the request is final.
/// tonic drops the handler future when the gateway cancels the gRPC call.
struct AbandonOnDrop<'a> {
    queue: &'a Queue,
    id: RequestId,
}

impl Drop for AbandonOnDrop<'_> {
    fn drop(&mut self) {
        // No effect if the request already has a final status.
        let _ = self.queue.finish(self.id, Status::Abandoned);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::time::Instant;

    const HOUR: Duration = Duration::from_secs(3600);

    fn call(tool: &str) -> Call {
        Call {
            agent: Some("inbox-triage".into()),
            server: Some("gmail".into()),
            action: Action::CallTool {
                name: tool.into(),
                arguments: json!({"to": "billing@example.com"}),
            },
            correlation: Some(Correlation {
                session: Some("session-1".into()),
                started: format!("start-{tool}"),
            }),
        }
    }

    async fn next_created(events: &mut broadcast::Receiver<Event>) -> RequestId {
        loop {
            if let Event::Created(id) = events.recv().await.unwrap() {
                return id;
            }
        }
    }

    #[tokio::test]
    async fn approval_ends_the_wait() {
        let queue = Queue::new(HOUR);
        let mut events = queue.subscribe();
        let asked = tokio::spawn({
            let queue = queue.clone();
            async move { queue.ask(call("send_email")).await }
        });

        let id = next_created(&mut events).await;
        assert_eq!(queue.pending().len(), 1);
        assert_eq!(queue.get(id).unwrap().call, call("send_email"));
        assert_eq!(queue.get(id).unwrap().finished, None);
        queue.decide(id, Decision::Approve).unwrap();

        assert_eq!(asked.await.unwrap(), Status::Approved);
        let request = queue.get(id).unwrap();
        assert_eq!(request.status, Status::Approved);
        assert!(request.finished.unwrap() >= request.created);
        assert!(queue.pending().is_empty());
    }

    #[tokio::test]
    async fn recent_lists_the_newest_requests_first() {
        let queue = Queue::new(HOUR);
        let mut events = queue.subscribe();
        for tool in ["search_emails", "send_email", "delete_email"] {
            tokio::spawn({
                let queue = queue.clone();
                async move { queue.ask(call(tool)).await }
            });
            next_created(&mut events).await;
        }

        let tools: Vec<_> = queue
            .recent(2)
            .into_iter()
            .map(|request| match request.call.action {
                Action::CallTool { name, .. } => name,
                other => panic!("expected a tool call, got {other:?}"),
            })
            .collect();
        assert_eq!(tools, ["delete_email", "send_email"]);
    }

    #[tokio::test]
    async fn denial_keeps_the_reason() {
        let queue = Queue::new(HOUR);
        let mut events = queue.subscribe();
        let asked = tokio::spawn({
            let queue = queue.clone();
            async move { queue.ask(call("delete_email")).await }
        });

        let id = next_created(&mut events).await;
        let denied = Decision::Deny {
            reason: "never delete".into(),
        };
        queue.decide(id, denied).unwrap();

        let expected = Status::Denied {
            reason: "never delete".into(),
        };
        assert_eq!(asked.await.unwrap(), expected);
    }

    #[tokio::test]
    async fn a_decision_is_final() {
        let queue = Queue::new(HOUR);
        let mut events = queue.subscribe();
        let asked = tokio::spawn({
            let queue = queue.clone();
            async move { queue.ask(call("send_email")).await }
        });
        let id = next_created(&mut events).await;
        queue.decide(id, Decision::Approve).unwrap();
        asked.await.unwrap();

        let second = queue.decide(
            id,
            Decision::Deny {
                reason: "too late".into(),
            },
        );
        assert_eq!(
            second,
            Err(DecideError::AlreadyFinal {
                id,
                status: Status::Approved
            })
        );
    }

    #[tokio::test]
    async fn deciding_an_unknown_request_fails() {
        let queue = Queue::new(HOUR);
        let id = RequestId(42);
        assert_eq!(
            queue.decide(id, Decision::Approve),
            Err(DecideError::NotFound(id))
        );
    }

    // `start_paused` stops the tokio clock. When all tasks wait, tokio moves
    // the clock forward to the next timer, so a 12-hour wait takes no time.
    #[tokio::test(start_paused = true)]
    async fn no_decision_expires_after_the_maximum_wait() {
        let queue = Queue::new(12 * HOUR);
        let start = Instant::now();

        assert_eq!(queue.ask(call("send_email")).await, Status::Expired);
        let waited = start.elapsed();
        assert!(waited >= 12 * HOUR && waited < 12 * HOUR + Duration::from_secs(1));

        let id = RequestId(1);
        assert_eq!(
            queue.decide(id, Decision::Approve),
            Err(DecideError::AlreadyFinal {
                id,
                status: Status::Expired
            })
        );
    }

    #[tokio::test]
    async fn a_dropped_wait_abandons_the_request() {
        let queue = Queue::new(HOUR);
        let mut events = queue.subscribe();
        let asked = tokio::spawn({
            let queue = queue.clone();
            async move { queue.ask(call("send_email")).await }
        });
        let id = next_created(&mut events).await;

        asked.abort();
        assert!(asked.await.unwrap_err().is_cancelled());

        assert_eq!(queue.get(id).unwrap().status, Status::Abandoned);
        assert_eq!(
            queue.decide(id, Decision::Approve),
            Err(DecideError::AlreadyFinal {
                id,
                status: Status::Abandoned
            })
        );
    }

    #[tokio::test]
    async fn requests_wait_independently() {
        let queue = Queue::new(HOUR);
        let mut events = queue.subscribe();
        let first = tokio::spawn({
            let queue = queue.clone();
            async move { queue.ask(call("send_email")).await }
        });
        let first_id = next_created(&mut events).await;
        let second = tokio::spawn({
            let queue = queue.clone();
            async move { queue.ask(call("search_emails")).await }
        });
        let second_id = next_created(&mut events).await;

        queue.decide(second_id, Decision::Approve).unwrap();
        assert_eq!(second.await.unwrap(), Status::Approved);
        assert_eq!(queue.get(first_id).unwrap().status, Status::Pending);

        queue.decide(first_id, Decision::Approve).unwrap();
        assert_eq!(first.await.unwrap(), Status::Approved);
    }

    #[tokio::test]
    async fn a_result_goes_to_the_call_with_the_same_correlation() {
        let queue = Queue::new(HOUR);
        let mut events = queue.subscribe();
        let asked = tokio::spawn({
            let queue = queue.clone();
            async move { queue.ask(call("send_email")).await }
        });
        let id = next_created(&mut events).await;
        queue.decide(id, Decision::Approve).unwrap();
        asked.await.unwrap();

        let correlation = call("send_email").correlation.unwrap();
        let recorded = queue.record_result(&correlation, r#"{"content":[]}"#.into());
        assert_eq!(recorded, Some(id));
        assert_eq!(
            queue.get(id).unwrap().result.as_deref(),
            Some(r#"{"content":[]}"#)
        );

        // Each call has one result.
        assert_eq!(queue.record_result(&correlation, "{}".into()), None);
        let unknown = Correlation {
            session: Some("other".into()),
            started: "other".into(),
        };
        assert_eq!(queue.record_result(&unknown, "{}".into()), None);
    }
}
