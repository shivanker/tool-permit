//! The approval queue: pending requests, the owner's decisions, and tool results.
//!
//! The queue keeps its state in memory. With a journal, it also sends a copy
//! of each changed request to [`crate::store`], which saves it in SQLite.
//! Then the queue keeps finished requests in memory for an hour only.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::time::Instant;
use tracing::{info, warn};

use crate::refused;

/// How long a queue with a journal keeps a finished request in memory. A
/// tool result that arrives later is not recorded.
const KEEP_FINISHED: Duration = Duration::from_secs(3600);

/// How many requests of one agent can wait for the owner at the same time.
/// Each pending request sends a notification, so this limits how hard one
/// agent can flood the owner.
const MAX_PENDING_PER_AGENT: usize = 50;

/// How many new requests one agent can create at once.
const BUDGET_BURST: f64 = 120.0;
/// How many more it earns each second.
const BUDGET_PER_SECOND: f64 = 2.0;

/// Receives a copy of each request when it changes, in order.
pub type Journal = mpsc::UnboundedSender<Request>;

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
    /// What the tool server asked before the agent sent this call, as the
    /// JSON text of its `inputRequests`, if tool-permit saw the question (see
    /// [`crate::questions`]). `None` if nothing matches.
    pub question: Option<String>,
}

/// What the call does.
///
/// `input_responses` and `request_state` are for a call that retries after
/// the tool server asked for more input (`resultType: "input_required"`).
/// `input_responses` is the agent's answer, as the JSON text that the agent
/// sent. `request_state` is the opaque text that the tool server gave. Both
/// have defaults, so a row that an older version saved still loads.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Action {
    /// An MCP `tools/call`.
    CallTool {
        name: String,
        arguments: Value,
        #[serde(default)]
        input_responses: Option<String>,
        #[serde(default)]
        request_state: Option<String>,
    },
    /// An MCP `resources/read`.
    ReadResource {
        uri: String,
        #[serde(default)]
        input_responses: Option<String>,
        #[serde(default)]
        request_state: Option<String>,
    },
    /// An MCP `prompts/get`.
    GetPrompt {
        name: String,
        #[serde(default)]
        arguments: Value,
        #[serde(default)]
        input_responses: Option<String>,
        #[serde(default)]
        request_state: Option<String>,
    },
    /// Any other MCP message that the gate (see [`crate::gate`]) held or
    /// refused: a request, a notification, a reply, or an HTTP request that
    /// carries no message.
    Message {
        /// The policy key of the message: its method name, or a key that
        /// starts with `:`, such as `:reply` (see [`crate::policy`]).
        method: String,
        /// The `params` of the message, or its `result` or `error`, as the
        /// JSON text that the agent sent. `None` if the message has none.
        #[serde(default)]
        params: Option<String>,
        /// What tool-permit does not know in the message.
        #[serde(default)]
        extras: Vec<Extra>,
        /// The JSON-RPC `id`, as JSON text. A reply goes to the question that
        /// has this ID, so the owner must see it.
        #[serde(default)]
        id: Option<String>,
        /// For a reply: `result` or `error`.
        #[serde(default)]
        part: Option<String>,
        /// The MCP session, from the `mcp-session-id` header.
        #[serde(default)]
        session: Option<String>,
        /// The size in bytes of the whole `params`, if a rule refused the
        /// message and `params` has only the start of it (see `refused.rs`).
        #[serde(default)]
        params_size: Option<u64>,
        /// The same for `id`.
        #[serde(default)]
        id_size: Option<u64>,
        /// How many unknown entries a refused message had besides `extras`.
        #[serde(default)]
        extras_omitted: u64,
    },
    /// A `tools/call`, `resources/read` or `prompts/get` that a rule refused,
    /// when its params are too big to keep, as text or as a parsed value (see
    /// `refused.rs`). It has the start of them, as text, so that nothing cut
    /// can pass for a real name or argument.
    ShortenedCall {
        method: String,
        /// The tool or prompt name, if it is short enough to keep whole.
        name: Option<String>,
        /// The start of the params as JSON text, or all of it if it is short.
        params: String,
        /// The size in bytes of the whole of that JSON text.
        params_size: u64,
    },
}

impl Action {
    /// A short description for logs. It never includes arguments, params or
    /// header values, because they can hold secrets.
    pub fn summary(&self) -> String {
        match self {
            Action::CallTool {
                name, arguments, ..
            } => format!("call_tool {name} ({} argument bytes)", size(arguments)),
            Action::ReadResource { .. } => "read_resource".to_owned(),
            Action::GetPrompt {
                name, arguments, ..
            } => format!("get_prompt {name} ({} argument bytes)", size(arguments)),
            Action::Message {
                method,
                extras,
                extras_omitted,
                ..
            } => {
                let extras = extras.len() as u64 + extras_omitted;
                format!("message {method} (extras: {extras})")
            }
            Action::ShortenedCall {
                method,
                name,
                params_size,
                ..
            } => {
                let name = name.as_deref().unwrap_or("(name not kept)");
                format!("shortened {method} {name} ({params_size} param bytes)")
            }
        }
    }
}

/// The size of the arguments as JSON, for the logs.
fn size(arguments: &Value) -> usize {
    match arguments {
        Value::Null => 0,
        arguments => arguments.to_string().len(),
    }
}

/// Something in an MCP message that tool-permit does not know: an unknown
/// `_meta` entry, or an unknown HTTP header. The owner sees it, because it
/// can carry data to the tool server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Extra {
    pub place: Place,
    /// The `_meta` key, or the header name.
    pub name: String,
    /// The header value, or the `_meta` value as JSON text.
    pub value: String,
    /// The size in bytes of the whole name and value, if a rule refused the
    /// message and `name` and `value` have only the start of them.
    #[serde(default)]
    pub full_size: Option<u64>,
}

/// Where an [`Extra`] is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Place {
    Meta,
    Header,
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
    /// The rule of the policy that decided this request, when no owner did,
    /// for example `agents.builder-vm-claude."tools/call" = "allow"`. `None`
    /// for a request that the owner decided.
    pub rule: Option<String>,
}

/// A change in the queue. Later, server-sent events and Web Push will
/// subscribe to these.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    Created(RequestId),
    Finished(RequestId),
    ResultRecorded(RequestId),
}

/// Why the queue takes no more requests from an agent for now.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum OverLimit {
    #[error("too many requests from this agent are waiting for the owner")]
    TooManyPending,
    #[error("this agent is creating requests too fast")]
    TooFast,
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
    journal: Option<Journal>,
}

#[derive(Default)]
struct State {
    next_id: u64,
    requests: BTreeMap<RequestId, Request>,
    /// Wakes the `ask` call of each pending request.
    waiters: HashMap<RequestId, oneshot::Sender<()>>,
    /// Finds the request for a tool result.
    by_correlation: HashMap<Correlation, RequestId>,
    /// Each agent's budget for new requests. The agents come from the API
    /// keys in the gateway config, so this stays small.
    budgets: HashMap<Option<String>, Budget>,
}

/// What one agent can still spend on new requests.
struct Budget {
    tokens: f64,
    updated: Instant,
}

impl Queue {
    /// A queue that keeps everything in memory.
    pub fn new(max_wait: Duration) -> Self {
        Self::build(max_wait, 0, None)
    }

    /// A queue that sends a copy of each changed request to `journal`. The
    /// first new request gets the ID after `last_id`.
    pub fn with_journal(max_wait: Duration, last_id: u64, journal: Journal) -> Self {
        Self::build(max_wait, last_id, Some(journal))
    }

    fn build(max_wait: Duration, last_id: u64, journal: Option<Journal>) -> Self {
        let (events, _) = broadcast::channel(256);
        let state = State {
            next_id: last_id,
            ..State::default()
        };
        Self {
            inner: Arc::new(Inner {
                max_wait,
                state: Mutex::new(state),
                events,
                journal,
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

    /// Checks that the agent can add a request to the queue, and takes one
    /// from its budget. Call this before `ask` and `record_decided`.
    ///
    /// agentgateway applies its rate limit after the gate, so that limit
    /// cannot stop a flood of messages that the gate holds or records.
    pub fn admit(&self, agent: Option<&str>) -> Result<(), OverLimit> {
        let mut state = self.state();
        let pending = state
            .requests
            .values()
            .filter(|request| request.status == Status::Pending)
            .filter(|request| request.call.agent.as_deref() == agent)
            .count();
        if pending >= MAX_PENDING_PER_AGENT {
            return Err(OverLimit::TooManyPending);
        }
        let now = Instant::now();
        let budget = state
            .budgets
            .entry(agent.map(str::to_owned))
            .or_insert(Budget {
                tokens: BUDGET_BURST,
                updated: now,
            });
        let earned = now.duration_since(budget.updated).as_secs_f64() * BUDGET_PER_SECOND;
        budget.tokens = (budget.tokens + earned).min(BUDGET_BURST);
        budget.updated = now;
        if budget.tokens < 1.0 {
            return Err(OverLimit::TooFast);
        }
        budget.tokens -= 1.0;
        Ok(())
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
            // Not possible: the queue keeps a finished request for an hour.
            // Fail closed.
            Err(DecideError::NotFound(_)) => Status::Expired,
        }
    }

    /// Records a call that a rule of the policy decided, without the owner.
    /// `rule` is the rule as text (see [`crate::policy::Verdict`]). The
    /// request is final when it appears, and nobody waits for it. Returns its
    /// ID.
    ///
    /// If the decision is `Approve` and the call has a correlation, the
    /// tool result is recorded with the request, as for a call that the owner
    /// approved.
    ///
    /// A call that the rule refused is recorded shortened (see `refused.rs`).
    /// One that it allowed is recorded whole.
    pub fn record_decided(
        &self,
        call: Call,
        decision: Decision,
        rule: impl Into<String>,
    ) -> RequestId {
        let call = match decision {
            Decision::Deny { .. } => refused::shorten(call),
            Decision::Approve => call,
        };
        let mut state = self.state();
        let id = self.insert(&mut state, call, decision.into(), Some(rule.into()));
        let _ = self.inner.events.send(Event::Finished(id));
        id
    }

    /// Records the owner's decision. A decision is final, so this fails if
    /// the request is not pending.
    ///
    /// `ask` times the wait with tokio's clock, which can stop while the host
    /// sleeps. So a decision also checks the wall clock: a request older than
    /// the maximum wait expires instead, and the decision fails.
    pub fn decide(&self, id: RequestId, decision: Decision) -> Result<(), DecideError> {
        let too_old = {
            let state = self.state();
            let request = state.requests.get(&id).ok_or(DecideError::NotFound(id))?;
            let age = SystemTime::now().duration_since(request.created);
            request.status == Status::Pending && age.is_ok_and(|age| age >= self.inner.max_wait)
        };
        if too_old {
            warn!(%id, "a decision came after the maximum wait, so the request expires");
            let _ = self.finish(id, Status::Expired);
        }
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
        self.save(request);
        let _ = self.inner.events.send(Event::ResultRecorded(id));
        Some(id)
    }

    fn create(&self, call: Call) -> (RequestId, oneshot::Receiver<()>) {
        let (wake, decided) = oneshot::channel();
        let mut state = self.state();
        let id = self.insert(&mut state, call, Status::Pending, None);
        state.waiters.insert(id, wake);
        (id, decided)
    }

    /// Adds a request with this status, saves it, and sends `Created`. The
    /// caller holds the lock.
    fn insert(
        &self,
        state: &mut State,
        call: Call,
        status: Status,
        rule: Option<String>,
    ) -> RequestId {
        if self.inner.journal.is_some() {
            forget_old_requests(state);
        }
        state.next_id += 1;
        let id = RequestId(state.next_id);
        info!(%id, agent = ?call.agent, action = %call.action.summary(), ?status, ?rule, "new request");
        // A tool result can arrive only for a call that runs.
        if let Some(correlation) = &call.correlation
            && matches!(status, Status::Pending | Status::Approved)
        {
            state.by_correlation.insert(correlation.clone(), id);
        }
        let now = SystemTime::now();
        let request = Request {
            id,
            call,
            finished: (status != Status::Pending).then_some(now),
            status,
            created: now,
            result: None,
            rule,
        };
        self.save(&request);
        state.requests.insert(id, request);
        // Send while the lock is held, so subscribers see events in the same
        // order as the changes. A send fails only when nobody subscribes.
        let _ = self.inner.events.send(Event::Created(id));
        id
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
        self.save(request);
        if let Some(wake) = state.waiters.remove(&id) {
            let _ = wake.send(()); // The `ask` call is gone if the request was abandoned.
        }
        let _ = self.inner.events.send(Event::Finished(id));
        Ok(())
    }

    /// Sends a copy of the request to the journal. The caller holds the lock,
    /// so the journal gets the changes in order.
    fn save(&self, request: &Request) {
        if let Some(journal) = &self.inner.journal
            && journal.send(request.clone()).is_err()
        {
            warn!(id = %request.id, "the journal is closed, so the request is not saved");
        }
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

/// Removes requests that finished more than [`KEEP_FINISHED`] ago. The
/// journal has saved them.
fn forget_old_requests(state: &mut State) {
    let Some(cutoff) = SystemTime::now().checked_sub(KEEP_FINISHED) else {
        return;
    };
    let old: HashSet<RequestId> = state
        .requests
        .values()
        .filter(|request| request.finished.is_some_and(|finished| finished < cutoff))
        .map(|request| request.id)
        .collect();
    if old.is_empty() {
        return;
    }
    state.requests.retain(|id, _| !old.contains(id));
    state.by_correlation.retain(|_, id| !old.contains(id));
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

    const HOUR: Duration = Duration::from_secs(3600);

    fn call(tool: &str) -> Call {
        Call {
            agent: Some("inbox-triage".into()),
            server: Some("gmail".into()),
            question: None,
            action: Action::CallTool {
                name: tool.into(),
                arguments: json!({"to": "billing@example.com"}),
                input_responses: None,
                request_state: None,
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
    async fn a_decision_after_the_maximum_wait_by_the_wall_clock_fails() {
        // As if the host slept: tokio's clock did not reach the end of the
        // wait, but the wall clock did.
        let queue = Queue::new(HOUR);
        let mut events = queue.subscribe();
        let asked = tokio::spawn({
            let queue = queue.clone();
            async move { queue.ask(call("send_email")).await }
        });
        let id = next_created(&mut events).await;
        queue.state().requests.get_mut(&id).unwrap().created -= 2 * HOUR;

        let late = queue.decide(id, Decision::Approve);
        let expired = Err(DecideError::AlreadyFinal {
            id,
            status: Status::Expired,
        });
        assert_eq!(late, expired);
        assert_eq!(asked.await.unwrap(), Status::Expired);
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
    async fn the_journal_gets_each_change_in_order() {
        let (journal, mut saved) = mpsc::unbounded_channel();
        let queue = Queue::with_journal(HOUR, 41, journal);
        let mut events = queue.subscribe();
        let asked = tokio::spawn({
            let queue = queue.clone();
            async move { queue.ask(call("send_email")).await }
        });
        let id = next_created(&mut events).await;
        assert_eq!(id, RequestId(42), "IDs continue after the last saved ID");
        queue.decide(id, Decision::Approve).unwrap();
        asked.await.unwrap();
        let correlation = call("send_email").correlation.unwrap();
        queue.record_result(&correlation, "{}".into()).unwrap();

        let created = saved.recv().await.unwrap();
        assert_eq!((created.id, created.status), (id, Status::Pending));
        let decided = saved.recv().await.unwrap();
        assert_eq!(decided.status, Status::Approved);
        assert!(decided.finished.is_some() && decided.result.is_none());
        let with_result = saved.recv().await.unwrap();
        assert_eq!(with_result.result.as_deref(), Some("{}"));
        assert!(saved.try_recv().is_err(), "no other changes");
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

    fn message(method: &str) -> Call {
        Call {
            agent: Some("inbox-triage".into()),
            server: None,
            question: None,
            action: Action::Message {
                method: method.into(),
                params: Some(r#"{"taskId":"t-1"}"#.into()),
                extras: vec![Extra {
                    place: Place::Header,
                    name: "x-extra".into(),
                    value: "value".into(),
                    full_size: None,
                }],
                id: None,
                part: None,
                session: None,
                params_size: None,
                id_size: None,
                extras_omitted: 0,
            },
            correlation: None,
        }
    }

    #[tokio::test]
    async fn a_recorded_decision_is_final_at_once() {
        let (journal, mut saved) = mpsc::unbounded_channel();
        let queue = Queue::with_journal(HOUR, 0, journal);
        let mut events = queue.subscribe();

        let deny = Decision::Deny {
            reason: String::new(),
        };
        let rule = r#"defaults."tasks/*" = "deny""#;
        let id = queue.record_decided(message("tasks/update"), deny, rule);

        let request = queue.get(id).unwrap();
        assert_eq!(
            request.status,
            Status::Denied {
                reason: String::new()
            }
        );
        assert_eq!(request.rule.as_deref(), Some(rule));
        assert!(request.finished.is_some());
        assert!(queue.pending().is_empty());
        assert_eq!(events.recv().await.unwrap(), Event::Created(id));
        assert_eq!(events.recv().await.unwrap(), Event::Finished(id));
        // The journal gets the request once, in its final state.
        assert_eq!(saved.recv().await.unwrap().status, request.status);
        assert!(saved.try_recv().is_err(), "no other changes");
        // Nobody can decide it again.
        assert!(matches!(
            queue.decide(id, Decision::Approve),
            Err(DecideError::AlreadyFinal { .. })
        ));
    }

    #[tokio::test]
    async fn a_request_that_the_owner_decided_has_no_rule() {
        let queue = Queue::new(HOUR);
        let mut events = queue.subscribe();
        tokio::spawn({
            let queue = queue.clone();
            async move { queue.ask(call("send_email")).await }
        });
        let id = next_created(&mut events).await;
        assert_eq!(queue.get(id).unwrap().rule, None);
        queue.decide(id, Decision::Approve).unwrap();
        assert_eq!(queue.get(id).unwrap().rule, None);
    }

    #[test]
    fn a_call_that_a_rule_approved_gets_its_result_and_one_that_a_rule_denied_does_not() {
        let queue = Queue::new(HOUR);
        let rule = r#"agents.inbox-triage."tools/call" = "allow""#;
        let approved = queue.record_decided(call("send_email"), Decision::Approve, rule);
        let denied = Decision::Deny {
            reason: String::new(),
        };
        let refused = queue.record_decided(call("delete_email"), denied, "built-in");

        let request = queue.get(approved).unwrap();
        assert_eq!(request.status, Status::Approved);
        assert_eq!(request.rule.as_deref(), Some(rule));
        let correlation = call("send_email").correlation.unwrap();
        assert_eq!(
            queue.record_result(&correlation, "{}".into()),
            Some(approved)
        );
        assert_eq!(queue.get(approved).unwrap().result.as_deref(), Some("{}"));

        // A denied call never runs, so no result can match it.
        let correlation = call("delete_email").correlation.unwrap();
        assert_eq!(queue.record_result(&correlation, "{}".into()), None);
        assert_eq!(queue.get(refused).unwrap().result, None);
    }

    #[test]
    fn a_message_action_survives_json_and_old_rows_still_load() {
        let action = message("tasks/update").action;
        let text = serde_json::to_string(&action).unwrap();
        assert!(text.contains(r#""kind":"message""#), "{text}");
        assert!(text.contains(r#""place":"header""#), "{text}");
        assert_eq!(serde_json::from_str::<Action>(&text).unwrap(), action);

        // The fields after `method` have defaults.
        let bare: Action = serde_json::from_str(r#"{"kind":"message","method":":reply"}"#).unwrap();
        assert_eq!(
            bare,
            Action::Message {
                method: ":reply".into(),
                params: None,
                extras: vec![],
                id: None,
                part: None,
                session: None,
                params_size: None,
                id_size: None,
                extras_omitted: 0,
            }
        );
    }

    #[test]
    fn a_message_row_from_before_shortened_records_still_loads() {
        // A row as the version before `params_size` saved it.
        let old = r#"{"kind":"message","method":"tasks/update","params":"{}","extras":[{"place":"header","name":"x-extra","value":"1"}],"id":"7","part":null,"session":"s-1"}"#;
        assert_eq!(
            serde_json::from_str::<Action>(old).unwrap(),
            Action::Message {
                method: "tasks/update".into(),
                params: Some("{}".into()),
                extras: vec![Extra {
                    place: Place::Header,
                    name: "x-extra".into(),
                    value: "1".into(),
                    full_size: None,
                }],
                id: Some("7".into()),
                part: None,
                session: Some("s-1".into()),
                params_size: None,
                id_size: None,
                extras_omitted: 0,
            }
        );
    }

    #[tokio::test]
    async fn only_the_record_of_a_refusal_is_shortened() {
        let queue = Queue::new(HOUR);
        let big = Call {
            action: Action::CallTool {
                name: "send_email".into(),
                arguments: json!({"body": "a".repeat(100_000)}),
                input_responses: None,
                request_state: None,
            },
            ..call("send_email")
        };
        let get = |id| queue.get(id).unwrap().call;

        let allowed = queue.record_decided(big.clone(), Decision::Approve, "rule");
        assert_eq!(get(allowed), big);

        let (held, _decided) = queue.create(big.clone());
        let reason = "no".to_owned();
        queue.decide(held, Decision::Deny { reason }).unwrap();
        assert_eq!(get(held), big, "the owner saw it, so it stays whole");

        let reason = String::new();
        let refused = queue.record_decided(big, Decision::Deny { reason }, "rule");
        let action = get(refused).action;
        assert!(
            matches!(action, Action::ShortenedCall { .. }),
            "{}",
            action.summary()
        );
    }

    #[test]
    fn rows_from_before_retries_and_prompts_still_load() {
        // A row from before the gate existed, and one from before the fields
        // `input_responses` and `request_state`.
        let old = r#"{"kind":"call_tool","name":"send_email","arguments":{"to":"a"}}"#;
        assert_eq!(
            serde_json::from_str::<Action>(old).unwrap(),
            Action::CallTool {
                name: "send_email".into(),
                arguments: json!({"to": "a"}),
                input_responses: None,
                request_state: None,
            }
        );
        let old = r#"{"kind":"read_resource","uri":"mem://a"}"#;
        assert_eq!(
            serde_json::from_str::<Action>(old).unwrap(),
            Action::ReadResource {
                uri: "mem://a".into(),
                input_responses: None,
                request_state: None,
            }
        );
    }

    #[test]
    fn a_retry_and_a_prompt_survive_json() {
        let actions = [
            Action::CallTool {
                name: "send".into(),
                arguments: json!({"id": 9007199254740993_u64}),
                input_responses: Some(r#"{ "q": {"action": "accept"} }"#.into()),
                request_state: Some("state-1".into()),
            },
            Action::GetPrompt {
                name: "summarize".into(),
                arguments: Value::Null,
                input_responses: None,
                request_state: Some("state-2".into()),
            },
        ];
        for action in actions {
            let text = serde_json::to_string(&action).unwrap();
            assert_eq!(serde_json::from_str::<Action>(&text).unwrap(), action);
        }
        let prompt: Action = serde_json::from_str(r#"{"kind":"get_prompt","name":"p"}"#).unwrap();
        assert_eq!(prompt.summary(), "get_prompt p (0 argument bytes)");
    }

    #[tokio::test]
    async fn an_agent_can_have_only_so_many_pending_requests() {
        let queue = Queue::new(HOUR);
        let agent = Some("inbox-triage");
        let mut waiting: Vec<_> = (0..MAX_PENDING_PER_AGENT)
            .map(|_| queue.create(call("send_email")))
            .collect();
        assert_eq!(queue.admit(agent), Err(OverLimit::TooManyPending));
        assert_eq!(queue.admit(Some("research-bot")), Ok(()));

        let (id, _) = waiting.pop().unwrap();
        queue.decide(id, Decision::Approve).unwrap();
        assert_eq!(queue.admit(agent), Ok(()));
    }

    #[tokio::test(start_paused = true)]
    async fn an_agent_over_its_budget_waits_for_more() {
        let queue = Queue::new(HOUR);
        let agent = Some("inbox-triage");
        for _ in 0..BUDGET_BURST as usize {
            assert_eq!(queue.admit(agent), Ok(()));
        }
        assert_eq!(queue.admit(agent), Err(OverLimit::TooFast));
        assert_eq!(queue.admit(Some("research-bot")), Ok(()));

        tokio::time::advance(Duration::from_secs(1)).await;
        for _ in 0..BUDGET_PER_SECOND as usize {
            assert_eq!(queue.admit(agent), Ok(()));
        }
        assert_eq!(queue.admit(agent), Err(OverLimit::TooFast));
    }

    #[test]
    fn the_summary_for_logs_hides_the_contents() {
        let summary = message("tasks/update").action.summary();
        assert_eq!(summary, "message tasks/update (extras: 1)");
        let call = call("send_email").action.summary();
        assert_eq!(call, "call_tool send_email (28 argument bytes)");
        assert!(!call.contains("billing@example.com"));
    }
}
