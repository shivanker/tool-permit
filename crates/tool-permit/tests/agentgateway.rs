//! End-to-end tests with the pinned agentgateway release.
//!
//! Each test starts, on localhost:
//! - an upstream tool server: the demo mailbox MCP server, or a fake server
//!   that records every request it gets,
//! - the tool-permit hook and gate (in this process, or as a child process),
//! - an agentgateway process with `fixtures/agentgateway.yaml`,
//! - an agent: an MCP client, or a raw HTTP client that sends any bytes.
//!
//! The tests need the agentgateway binary, so they are ignored by default.
//! Run `scripts/fetch-agentgateway.sh` (or set `AGENTGATEWAY_BIN`), then
//! `cargo test -- --include-ignored`. The gateway logs go to
//! `target/tmp/agentgateway-<test>.log`.

use std::collections::HashMap;
use std::net::TcpListener as StdTcpListener;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, Method};
use axum::response::{IntoResponse, Response};
use demo_mail::Executed;
use reqwest::StatusCode;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ClientConfig, ProtocolVersion,
};
use rmcp::service::{ClientLifecycleMode, ClientServiceExt, Peer, RoleClient, RunningService};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::{ServiceError, ServiceExt};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::net::TcpListener;
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::broadcast;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tool_permit::gateway_config::Watch;
use tool_permit::hook;
use tool_permit::policy::Policy;
use tool_permit::queue::{
    Action, Decision, Event, Extra, Place, Queue, Request, RequestId, Status,
};

/// An MCP client connection: the agent in each test.
type Agent = RunningService<RoleClient, ClientConfig>;

/// How the agent's MCP client starts.
#[derive(Clone, Copy)]
enum Handshake {
    /// `initialize` with protocol 2025-11-25. The client gets an MCP session.
    Session,
    /// `server/discover` with protocol 2026-07-28. The client has no session.
    Sessionless,
}

const HOUR: Duration = Duration::from_secs(3600);
/// How long a test waits for something that must occur soon.
const SOON: Duration = Duration::from_secs(10);
const INBOX_TRIAGE_KEY: &str = "key-inbox-triage";
const RESEARCH_BOT_KEY: &str = "key-research-bot";

// ---- The upstream tool servers --------------------------------------------

/// Serves the demo mailbox over streamable HTTP. Returns its port.
async fn serve_demo_mail(executed: Executed) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { demo_mail::serve(listener, executed, &[]).await });
    port
}

/// One HTTP request that reached the recording tool server.
#[derive(Clone, Debug)]
struct Seen {
    verb: String,
    headers: HashMap<String, String>,
    /// The body, if it is JSON.
    body: Option<Value>,
}

/// A fake MCP tool server that records every HTTP request that reaches it.
/// The tests use it to see what passed the gateway.
#[derive(Clone, Default)]
struct Recorder {
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Recorder {
    fn all(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }

    /// How many HTTP requests have arrived.
    fn total(&self) -> usize {
        self.seen.lock().unwrap().len()
    }

    /// The requests and notifications that have this method.
    fn with_method(&self, method: &str) -> Vec<Seen> {
        let is_it = |seen: &Seen| {
            seen.body
                .as_ref()
                .is_some_and(|body| body["method"] == method)
        };
        self.all().into_iter().filter(is_it).collect()
    }

    /// How many replies arrived: a result or an error that has no method.
    fn replies(&self) -> usize {
        let is_reply = |seen: &Seen| {
            seen.body.as_ref().is_some_and(|body| {
                body.get("method").is_none()
                    && (body.get("result").is_some() || body.get("error").is_some())
            })
        };
        self.all().iter().filter(|seen| is_reply(seen)).count()
    }

    /// Serves on a free port. Returns the port.
    async fn serve(&self) -> u16 {
        let router = axum::Router::new()
            .route("/mcp", axum::routing::any(record))
            .with_state(self.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, router).await });
        port
    }
}

async fn record(
    State(recorder): State<Recorder>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let json: Option<Value> = serde_json::from_slice(&body).ok();
    let headers = headers
        .iter()
        .map(|(name, value)| (name.to_string(), value.to_str().unwrap_or("").to_owned()))
        .collect();
    recorder.seen.lock().unwrap().push(Seen {
        verb: method.to_string(),
        headers,
        body: json.clone(),
    });
    match method {
        Method::GET => StatusCode::METHOD_NOT_ALLOWED.into_response(),
        Method::DELETE => StatusCode::NO_CONTENT.into_response(),
        _ => {
            let Some(message) = json else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            // Notifications and replies get no answer.
            let (Some(name), Some(id)) = (message["method"].as_str(), message.get("id")) else {
                return StatusCode::ACCEPTED.into_response();
            };
            let result = fake_result(name, &message["params"]);
            let mut response =
                Json(json!({"jsonrpc": "2.0", "id": id, "result": result})).into_response();
            if name == "initialize" {
                let session = HeaderValue::from_static("upstream-session-1");
                response.headers_mut().insert("mcp-session-id", session);
            }
            response
        }
    }
}

/// The result that the fake tool server gives for a request.
fn fake_result(method: &str, params: &Value) -> Value {
    let capabilities = json!({
        "tools": {}, "prompts": {}, "resources": {"subscribe": true},
        "completions": {}, "logging": {},
    });
    let server_info = json!({"name": "fake", "version": "0"});
    let now = "2026-01-01T00:00:00Z";
    // The questions of a tool server that needs more input. A call, a prompt
    // request or a resource read that has the marker gets them, with a state
    // for the retry. So does `tasks/get` for the task `t-input`.
    let asks = params["name"] == ASK_ME || params["uri"] == ASK_ME_URI;
    match method {
        "tools/call" | "prompts/get" | "resources/read" if asks => json!({
            "resultType": "input_required",
            "inputRequests": ask_questions(),
            "requestState": format!("state-{method}"),
        }),
        "tasks/get" if params["taskId"] == "t-input" => json!({
            "taskId": "t-input", "status": "input_required", "createdAt": now,
            "lastUpdatedAt": now, "ttlMs": 1000, "resultType": "complete",
            "inputRequests": ask_questions(),
        }),
        "initialize" => json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-11-25"),
            "capabilities": capabilities,
            "serverInfo": server_info,
        }),
        "server/discover" => json!({
            "resultType": "complete",
            "supportedVersions": ["2026-07-28", "2025-11-25"],
            "capabilities": capabilities,
            "ttlMs": 1000,
            "cacheScope": "private",
            "_meta": {"io.modelcontextprotocol/serverInfo": server_info},
        }),
        "tools/list" => json!({"tools": [{"name": "send", "inputSchema": {"type": "object"}}]}),
        "prompts/list" => json!({"prompts": []}),
        "resources/list" => json!({"resources": []}),
        "resources/templates/list" => json!({"resourceTemplates": []}),
        "tools/call" => json!({"content": []}),
        "prompts/get" => json!({"messages": []}),
        "resources/read" => json!({"contents": []}),
        "completion/complete" => json!({"completion": {"values": []}}),
        "tasks/get" => json!({
            "taskId": "t-1", "status": "working", "createdAt": now,
            "lastUpdatedAt": now, "ttlMs": 1000, "resultType": "complete",
        }),
        _ => json!({}),
    }
}

/// The name (or resource URI) that makes the fake tool server ask a question.
const ASK_ME: &str = "ask_me";
const ASK_ME_URI: &str = "mem://ask-me";

/// What the fake tool server asks, as `inputRequests`.
fn ask_questions() -> Value {
    json!({"q1": {
        "method": "elicitation/create",
        "params": {"message": "Which account should I use?", "requestedSchema": {"type": "object"}},
    }})
}

// ---- The test harness ----------------------------------------------------

/// The tool server that the gateway proxies.
#[derive(Clone, Copy)]
enum Backend {
    DemoMail,
    Recorder,
}

/// How a test sets up the stack.
struct Setup {
    max_wait: Duration,
    backend: Backend,
    /// The policy file, as TOML text.
    policy: &'static str,
    /// Whether tool-permit runs. If not, the gateway's address for it is a
    /// port that nothing listens on.
    tool_permit_up: bool,
    /// The `localRateLimit` policy for the gateway config, if any.
    rate_limit: &'static str,
    /// Whether the gateway has a second tool server, `drive`, served by
    /// `Harness::second`. With two, agentgateway puts the target name in
    /// front of each tool name.
    second_target: bool,
    /// Whether the gateway config has the hook block (`mcpGuardrails`), as
    /// the shipped config does.
    hook_block: bool,
    /// Whether tool-permit watches the gateway config, and refuses
    /// everything while the file fails its check.
    watch_gateway_config: bool,
    /// How long tool-permit refuses after a change of the gateway config.
    settle: Duration,
}

impl Default for Setup {
    fn default() -> Self {
        Self {
            max_wait: HOUR,
            backend: Backend::DemoMail,
            policy: "",
            tool_permit_up: true,
            rate_limit: "",
            second_target: false,
            hook_block: true,
            watch_gateway_config: false,
            settle: Duration::ZERO,
        }
    }
}

struct Harness {
    queue: Queue,
    events: broadcast::Receiver<Event>,
    executed: Executed,
    recorder: Recorder,
    /// The recording tool server of the second target, if the setup has one.
    second: Recorder,
    mcp_url: String,
    _gateway: Child,
}

impl Harness {
    async fn start(test: &str, max_wait: Duration) -> Self {
        let setup = Setup {
            max_wait,
            ..Setup::default()
        };
        Self::start_with(test, setup).await
    }

    /// Starts the stack with a recording tool server.
    async fn start_recording(test: &str, policy: &'static str) -> Self {
        let setup = Setup {
            backend: Backend::Recorder,
            policy,
            ..Setup::default()
        };
        Self::start_with(test, setup).await
    }

    async fn start_with(test: &str, setup: Setup) -> Self {
        let executed = Executed::default();
        let recorder = Recorder::default();
        let upstream_port = match setup.backend {
            Backend::DemoMail => serve_demo_mail(executed.clone()).await,
            Backend::Recorder => recorder.serve().await,
        };

        let queue = Queue::new(setup.max_wait);
        let events = queue.subscribe();
        let hook_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hook_port = hook_listener.local_addr().unwrap().port();
        if setup.tool_permit_up {
            let policy = Arc::new(Policy::parse(setup.policy).unwrap());
            let watch = setup.watch_gateway_config.then(|| {
                Watch::with_settle(gateway_config_path(test), setup.max_wait, setup.settle)
            });
            tokio::spawn(hook::serve(hook_listener, queue.clone(), policy, watch));
        } else {
            drop(hook_listener); // Nothing listens on the port now.
        }

        let second = Recorder::default();
        let more_targets = if setup.second_target {
            let port = second.serve().await;
            format!("- name: drive\n    mcp:\n      host: http://127.0.0.1:{port}/mcp")
        } else {
            String::new()
        };
        let (gateway, gateway_port) = start_gateway(
            test,
            hook_port,
            upstream_port,
            setup.rate_limit,
            &more_targets,
            setup.hook_block,
        )
        .await;
        Self {
            queue,
            events,
            executed,
            recorder,
            second,
            mcp_url: format!("http://127.0.0.1:{gateway_port}/mcp"),
            _gateway: gateway,
        }
    }

    /// Connects an MCP client (the agent) to the gateway with an API key,
    /// with the session-based handshake.
    async fn connect(&self, key: &str) -> Result<Agent, String> {
        self.connect_with(key, Handshake::Session).await
    }

    /// Connects an MCP client (the agent) to the gateway with an API key.
    ///
    /// The handshake is always explicit. With its default settings, rmcp 3.5
    /// sends `initialize` with version 2026-07-28 and no version header, and
    /// agentgateway 1.6 correctly refuses that mix.
    async fn connect_with(&self, key: &str, handshake: Handshake) -> Result<Agent, String> {
        let config =
            StreamableHttpClientTransportConfig::with_uri(self.mcp_url.clone()).auth_header(key);
        let transport = StreamableHttpClientTransport::from_config(config);
        let client = ClientConfig::default();
        let connecting = async {
            match handshake {
                Handshake::Session => {
                    client
                        .with_protocol_version(ProtocolVersion::LATEST_WITH_INITIALIZE)
                        .serve(transport)
                        .await
                }
                Handshake::Sessionless => {
                    let lifecycle = ClientLifecycleMode::Discover {
                        preferred_versions: vec![ProtocolVersion::V_2026_07_28],
                    };
                    client.serve_with_lifecycle(transport, lifecycle).await
                }
            }
        };
        // The handshake passes without a card, so it must not wait.
        let connected = timeout(SOON, connecting)
            .await
            .expect("the handshake was held or not answered");
        connected.map_err(|e| e.to_string())
    }

    /// A raw HTTP client that sends any bytes to the gateway, with an API key.
    fn raw(&self, key: &str) -> Raw {
        Raw::new(&self.mcp_url, key)
    }

    /// Waits for the next request that tool-permit holds. It skips requests
    /// that a rule decided at once.
    async fn next_pending(&mut self) -> Request {
        timeout(SOON, async {
            loop {
                if let Event::Created(id) = self.events.recv().await.unwrap() {
                    let request = self.queue.get(id).unwrap();
                    if request.status == Status::Pending {
                        return request;
                    }
                }
            }
        })
        .await
        .expect("no call reached tool-permit")
    }

    /// Waits until tool-permit records the tool result for the request.
    async fn result_of(&mut self, id: RequestId) -> String {
        timeout(SOON, async {
            while self.queue.get(id).unwrap().result.is_none() {
                self.events.recv().await.unwrap();
            }
        })
        .await
        .expect("no tool result reached tool-permit");
        self.queue.get(id).unwrap().result.unwrap()
    }

    fn executed(&self) -> Vec<String> {
        self.executed.lock().unwrap().clone()
    }
}

/// Where `start_gateway` writes the gateway config of a test.
fn gateway_config_path(test: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("agentgateway-{test}.yaml"))
}

/// Starts an agentgateway process with the test config. Returns it and the
/// port of its MCP listener.
async fn start_gateway(
    test: &str,
    hook_port: u16,
    upstream_port: u16,
    rate_limit: &str,
    more_targets: &str,
    hook_block: bool,
) -> (Child, u16) {
    let gateway_port = free_port();
    let mut config = include_str!("fixtures/agentgateway.yaml")
        .replace("{GATEWAY_PORT}", &gateway_port.to_string())
        .replace("{HOOK_PORT}", &hook_port.to_string())
        .replace("{UPSTREAM_PORT}", &upstream_port.to_string())
        .replace("    # {RATE_LIMIT}", rate_limit)
        .replace("# {MORE_TARGETS}", more_targets);
    if !hook_block {
        // As a hand edit of a deployment could lose it: the block is gone,
        // and the rest of the file is as before.
        let start = config.find("    mcpGuardrails:\n").unwrap();
        let end = config.find("  targets:\n").unwrap();
        config.replace_range(start..end, "");
    }
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    let config_path = gateway_config_path(test);
    std::fs::write(&config_path, config).unwrap();
    let log = std::fs::File::create(dir.join(format!("agentgateway-{test}.log"))).unwrap();

    let gateway = Command::new(agentgateway_bin())
        .arg("-f")
        .arg(&config_path)
        .stdout(log.try_clone().unwrap())
        .stderr(log)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("cannot start agentgateway");
    wait_for_port(gateway_port).await;
    (gateway, gateway_port)
}

/// A raw HTTP client for the MCP endpoint of the gateway. It sends the bytes
/// that a test gives it, and does not parse the answers.
struct Raw {
    http: reqwest::Client,
    url: String,
    key: String,
    /// The MCP session ID, after `handshake`.
    session: Option<String>,
}

impl Raw {
    fn new(url: &str, key: &str) -> Self {
        Self {
            http: reqwest::Client::new(),
            url: url.to_owned(),
            key: key.to_owned(),
            session: None,
        }
    }

    /// Starts an MCP session: `initialize`, then `notifications/initialized`.
    async fn handshake(&mut self) {
        let initialize = json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": {"name": "raw", "version": "0"},
            },
        });
        let mut last = (StatusCode::IM_A_TEAPOT, String::new());
        // The gateway can need a moment after it opens its port.
        for _ in 0..40 {
            let request = self.builder(initialize.to_string(), &[]).send();
            let response = timeout(SOON, request)
                .await
                .expect("the handshake was held or not answered")
                .unwrap();
            let status = response.status();
            if status.is_success() {
                let session = response.headers().get("mcp-session-id");
                self.session = Some(session.expect("no session ID").to_str().unwrap().to_owned());
                break;
            }
            last = (status, response.text().await.unwrap_or_default());
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        assert!(self.session.is_some(), "the handshake failed: {last:?}");
        let initialized = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
        let (status, body) = self.post(initialized.to_string(), &[]).await;
        assert!(status.is_success(), "{status} {body}");
    }

    fn builder(&self, body: impl Into<Vec<u8>>, extra: &[(&str, &str)]) -> reqwest::RequestBuilder {
        let mut request = self
            .http
            .post(&self.url)
            .header("authorization", format!("Bearer {}", self.key))
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .body(body.into());
        if let Some(session) = &self.session {
            request = request.header("mcp-session-id", session);
        }
        for (name, value) in extra {
            request = request.header(*name, *value);
        }
        request
    }

    /// Sends a POST and waits for the answer. The answer must come soon, so
    /// use this for messages that the gateway does not hold.
    async fn post(&self, body: impl Into<Vec<u8>>, extra: &[(&str, &str)]) -> (StatusCode, String) {
        let request = self.builder(body, extra);
        timeout(SOON, async {
            let response = request.send().await.unwrap();
            let status = response.status();
            (status, response.text().await.unwrap_or_default())
        })
        .await
        .expect("the request was held or not answered")
    }

    /// Sends a POST in a task, so the test can act while the gate holds it.
    fn spawn_post(
        &self,
        body: impl Into<Vec<u8>>,
        extra: &[(&str, &str)],
    ) -> JoinHandle<(StatusCode, String)> {
        let request = self.builder(body, extra);
        tokio::spawn(async move {
            let response = request.send().await.unwrap();
            let status = response.status();
            (status, response.text().await.unwrap_or_default())
        })
    }
}

/// Waits for a held raw request to be answered.
async fn answered(call: JoinHandle<(StatusCode, String)>) -> (StatusCode, String) {
    timeout(SOON, call)
        .await
        .expect("the request was not answered")
        .unwrap()
}

fn agentgateway_bin() -> PathBuf {
    let path = std::env::var_os("AGENTGATEWAY_BIN").map_or_else(
        || PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.tools/agentgateway"),
        PathBuf::from,
    );
    assert!(
        path.exists(),
        "agentgateway is not at {}. Run scripts/fetch-agentgateway.sh, or set AGENTGATEWAY_BIN.",
        path.display()
    );
    path
}

fn free_port() -> u16 {
    let listener = StdTcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

async fn wait_for_port(port: u16) {
    timeout(SOON, async {
        while tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_err()
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("agentgateway did not start");
}

/// Calls a tool in a task, so the test can act while the call is held.
fn call_tool(
    client: &Agent,
    name: &str,
    arguments: Value,
) -> JoinHandle<Result<CallToolResult, ServiceError>> {
    let peer: Peer<RoleClient> = client.peer().clone();
    let params = CallToolRequestParams::new(name.to_owned())
        .with_arguments(arguments.as_object().unwrap().clone());
    tokio::spawn(async move {
        match peer.call_tool_once(params).await? {
            CallToolResponse::Complete(result) => Ok(result),
            other => panic!("expected a complete result, got {other:?}"),
        }
    })
}

/// Waits for a held call to finish, and returns its result.
async fn finished(call: JoinHandle<Result<CallToolResult, ServiceError>>) -> CallToolResult {
    timeout(SOON, call)
        .await
        .expect("the call did not finish")
        .unwrap()
        .expect("the call failed at the protocol level")
}

fn text(result: &CallToolResult) -> String {
    serde_json::to_string(&result.content).unwrap()
}

fn send_email_args() -> Value {
    json!({"to": "billing@example.com", "subject": "Re: Invoice 4471", "body": "Confirming receipt."})
}

// ---- The tests -----------------------------------------------------------

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn an_approved_call_runs_and_its_result_is_recorded() {
    let mut h = Harness::start("approve", HOUR).await;
    let client = h.connect(INBOX_TRIAGE_KEY).await.unwrap();

    let call = call_tool(&client, "send_email", send_email_args());
    let request = h.next_pending().await;
    assert_eq!(request.call.agent.as_deref(), Some("inbox-triage"));
    assert_eq!(request.call.server.as_deref(), Some("gmail"));
    assert_eq!(
        request.call.action,
        Action::CallTool {
            name: "send_email".into(),
            arguments: send_email_args(),
            input_responses: None,
            request_state: None,
        }
    );
    let correlation = request.call.correlation.as_ref().expect("no correlation");
    assert!(correlation.session.is_some(), "no MCP session ID");
    assert!(h.executed().is_empty(), "the tool ran before approval");

    h.queue.decide(request.id, Decision::Approve).unwrap();
    let result = finished(call).await;

    assert_ne!(result.is_error, Some(true), "{result:?}");
    assert!(text(&result).contains("Sent"), "{result:?}");
    assert_eq!(h.executed(), ["send_email"]);
    let stored = h.result_of(request.id).await;
    assert!(stored.contains("Sent \\\"Re: Invoice 4471\\\""), "{stored}");
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_denied_call_never_reaches_the_tool() {
    let mut h = Harness::start("deny", HOUR).await;
    let client = h.connect(INBOX_TRIAGE_KEY).await.unwrap();

    let call = call_tool(&client, "delete_email", json!({"id": "101"}));
    let request = h.next_pending().await;
    let deny = Decision::Deny {
        reason: "agents may never delete email".into(),
    };
    h.queue.decide(request.id, deny).unwrap();
    let result = finished(call).await;

    // The agent sees an ordinary tool error with the owner's reason.
    assert_eq!(result.is_error, Some(true), "{result:?}");
    let message = text(&result);
    assert!(
        message.contains("Denied by the owner: agents may never delete email"),
        "{message}"
    );
    assert!(message.contains("Do not retry this call"), "{message}");
    assert!(h.executed().is_empty(), "the denied tool ran");
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_held_call_does_not_block_other_calls() {
    let mut h = Harness::start("parallel", HOUR).await;
    let client = h.connect(INBOX_TRIAGE_KEY).await.unwrap();

    let send = call_tool(&client, "send_email", send_email_args());
    let held = h.next_pending().await;
    let search = call_tool(&client, "search_emails", json!({"query": "invoice"}));
    let quick = h.next_pending().await;

    h.queue.decide(quick.id, Decision::Approve).unwrap();
    let result = finished(search).await;
    assert!(text(&result).contains("2 results"), "{result:?}");
    assert_eq!(h.queue.get(held.id).unwrap().status, Status::Pending);
    assert!(!send.is_finished());

    h.queue.decide(held.id, Decision::Approve).unwrap();
    finished(send).await;
    assert_eq!(h.executed(), ["search_emails", "send_email"]);
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn an_unanswered_call_expires() {
    let mut h = Harness::start("expire", Duration::from_secs(1)).await;
    let client = h.connect(INBOX_TRIAGE_KEY).await.unwrap();

    let call = call_tool(&client, "send_email", send_email_args());
    let request = h.next_pending().await;
    let result = finished(call).await;

    assert_eq!(result.is_error, Some(true), "{result:?}");
    assert!(text(&result).contains("Not approved in time"), "{result:?}");
    assert_eq!(h.queue.get(request.id).unwrap().status, Status::Expired);
    assert!(h.executed().is_empty(), "the expired tool ran");
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn the_agent_name_comes_from_its_api_key() {
    let mut h = Harness::start("agents", HOUR).await;
    let client = h.connect(RESEARCH_BOT_KEY).await.unwrap();

    let _call = call_tool(&client, "search_emails", json!({"query": "invoice"}));
    let request = h.next_pending().await;

    assert_eq!(request.call.agent.as_deref(), Some("research-bot"));
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn an_unknown_api_key_never_reaches_tool_permit() {
    let h = Harness::start("unknown-key", HOUR).await;

    assert!(h.connect("key-nobody").await.is_err());
    assert!(h.queue.pending().is_empty());
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_sessionless_client_is_held_and_its_result_is_recorded() {
    let mut h = Harness::start("sessionless", HOUR).await;
    let client = h
        .connect_with(INBOX_TRIAGE_KEY, Handshake::Sessionless)
        .await
        .unwrap();

    let call = call_tool(&client, "send_email", send_email_args());
    let request = h.next_pending().await;
    assert_eq!(request.call.agent.as_deref(), Some("inbox-triage"));
    let correlation = request.call.correlation.as_ref().expect("no correlation");
    assert_eq!(correlation.session, None);

    h.queue.decide(request.id, Decision::Approve).unwrap();
    let result = finished(call).await;
    assert!(text(&result).contains("Sent"), "{result:?}");
    let stored = h.result_of(request.id).await;
    assert!(stored.contains("Sent"), "{stored}");
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_held_call_is_abandoned_when_the_agent_disconnects() {
    let mut h = Harness::start("disconnect", HOUR).await;
    let client = h.connect(INBOX_TRIAGE_KEY).await.unwrap();

    let call = call_tool(&client, "send_email", send_email_args());
    let request = h.next_pending().await;
    call.abort();
    client.cancel().await.unwrap(); // Closes the MCP session.

    // agentgateway cancels the held gRPC call, and tonic drops the handler.
    timeout(SOON, async {
        while h.queue.get(request.id).unwrap().status == Status::Pending {
            h.events.recv().await.unwrap();
        }
    })
    .await
    .expect("the request is still pending");
    assert_eq!(h.queue.get(request.id).unwrap().status, Status::Abandoned);
    assert!(h.executed().is_empty(), "the abandoned tool ran");
}

// ---- The gate: what waits for the owner ---------------------------------------

/// Messages that the gate holds by default. Each has the policy key that the
/// gate gives it, and the message as the agent sends it.
fn held_messages() -> Vec<(&'static str, Value)> {
    let request = |id: u64, method: &str, params: Value| json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
    vec![
        (
            "tasks/update",
            request(
                11,
                "tasks/update",
                json!({"taskId": "t-1", "inputResponses": {"q": {"action": "accept"}}}),
            ),
        ),
        (
            "tasks/cancel",
            request(12, "tasks/cancel", json!({"taskId": "t-1"})),
        ),
        (
            "completion/complete",
            request(
                13,
                "completion/complete",
                json!({"ref": {"type": "ref/prompt", "name": "p"}, "argument": {"name": "a", "value": "b"}}),
            ),
        ),
        (
            "resources/subscribe",
            request(14, "resources/subscribe", json!({"uri": "mem://a"})),
        ),
        (
            "resources/unsubscribe",
            request(15, "resources/unsubscribe", json!({"uri": "mem://a"})),
        ),
        (
            "logging/setLevel",
            request(16, "logging/setLevel", json!({"level": "debug"})),
        ),
        (
            ":reply",
            json!({"jsonrpc": "2.0", "id": 5, "result": {"action": "accept", "content": {"ok": true}}}),
        ),
        (
            ":reply",
            json!({"jsonrpc": "2.0", "id": null, "error": {"code": 1, "message": "no"}}),
        ),
        (
            "notifications/progress",
            json!({"jsonrpc": "2.0", "method": "notifications/progress", "params": {"progressToken": 1, "progress": 1}}),
        ),
        (
            "notifications/acme/custom",
            json!({"jsonrpc": "2.0", "method": "notifications/acme/custom", "params": {"data": "x"}}),
        ),
    ]
}

/// How many messages like this one have reached the recording tool server.
fn reached(recorder: &Recorder, key: &str) -> usize {
    if key == ":reply" {
        recorder.replies()
    } else {
        recorder.with_method(key).len()
    }
}

/// The part of a message that the gate stores: `params`, `result` or `error`.
fn content_of(message: &Value) -> &Value {
    ["params", "result", "error"]
        .iter()
        .find_map(|name| message.get(*name))
        .expect("the message has no content")
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn held_messages_wait_and_reach_the_tool_server_only_after_approval() {
    let mut h = Harness::start_recording("gate-approve", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;

    for (key, message) in held_messages() {
        let before = reached(&h.recorder, key);
        let call = agent.spawn_post(message.to_string(), &[]);
        let request = h.next_pending().await;

        let Action::Message {
            method,
            params,
            extras,
            ..
        } = &request.call.action
        else {
            panic!("{key}: expected a message, got {:?}", request.call.action);
        };
        assert_eq!(method, key);
        assert_eq!(request.call.agent.as_deref(), Some("inbox-triage"));
        let stored: Value = serde_json::from_str(params.as_deref().unwrap()).unwrap();
        assert_eq!(&stored, content_of(&message), "{key}");
        assert!(extras.is_empty(), "{key}: {extras:?}");
        let everything = format!("{request:?}");
        assert!(!everything.contains(INBOX_TRIAGE_KEY), "{everything}");

        // The tool server sees nothing while the owner has not decided.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            reached(&h.recorder, key),
            before,
            "{key} ran before approval"
        );
        assert!(!call.is_finished(), "{key}");

        h.queue.decide(request.id, Decision::Approve).unwrap();
        let (status, body) = answered(call).await;
        assert!(status.is_success(), "{key}: {status} {body}");
        assert_eq!(reached(&h.recorder, key), before + 1, "{key}");
    }
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_denied_message_never_reaches_the_tool_server() {
    let mut h = Harness::start_recording("gate-deny", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;

    for (key, message) in held_messages() {
        let before = reached(&h.recorder, key);
        let call = agent.spawn_post(message.to_string(), &[]);
        let request = h.next_pending().await;
        let reason = format!("{key} is not allowed");
        h.queue
            .decide(
                request.id,
                Decision::Deny {
                    reason: reason.clone(),
                },
            )
            .unwrap();

        let (status, body) = answered(call).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{key}: {body}");
        let error: Value = serde_json::from_str(&body).unwrap_or_else(|_| panic!("{key}: {body}"));
        assert_eq!(error["jsonrpc"], "2.0", "{key}: {body}");
        assert_eq!(error["id"], message["id"].clone(), "{key}: {body}");
        let text = error["error"]["message"].as_str().unwrap();
        assert!(
            text.contains(&format!("Denied by the owner: {reason}")),
            "{text}"
        );
        assert!(text.contains("Do not retry this call"), "{text}");
        assert_eq!(
            reached(&h.recorder, key),
            before,
            "{key} reached the tool server"
        );
    }
}

/// The message of the JSON-RPC error in a response body.
fn error_message(body: &str) -> String {
    let error: Value = serde_json::from_str(body).unwrap_or_else(|_| panic!("not JSON: {body}"));
    error["error"]["message"].as_str().unwrap().to_owned()
}

fn rpc(id: u64, method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn the_handshake_and_lists_create_no_request() {
    let h = Harness::start_recording("gate-chatter", "").await;
    for handshake in [Handshake::Session, Handshake::Sessionless] {
        let client = h.connect_with(INBOX_TRIAGE_KEY, handshake).await.unwrap();
        let peer = client.peer();
        peer.list_all_tools().await.unwrap();
        peer.list_all_prompts().await.unwrap();
        peer.list_all_resources().await.unwrap();
        peer.list_all_resource_templates().await.unwrap();
        client.cancel().await.unwrap(); // Closes the session, if there is one.
    }
    assert!(!h.recorder.with_method("initialize").is_empty());
    assert!(!h.recorder.with_method("server/discover").is_empty());
    assert!(!h.recorder.with_method("tools/list").is_empty());
    // Ending a session is an HTTP DELETE. The gate lets it through.
    let seen = h.recorder.all();
    assert!(seen.iter().any(|seen| seen.verb == "DELETE"));
    // The agent's key stays in the gateway.
    assert!(
        seen.iter()
            .all(|seen| !seen.headers.contains_key("authorization"))
    );

    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    for (method, params) in [
        ("ping", json!({})),
        ("tasks/get", json!({"taskId": "t-1"})),
        ("tools/list", json!({})),
    ] {
        let before = h.recorder.with_method(method).len();
        let (status, body) = agent.post(rpc(31, method, params).to_string(), &[]).await;
        assert!(status.is_success(), "{method}: {status} {body}");
        assert_eq!(h.recorder.with_method(method).len(), before + 1, "{method}");
    }
    assert!(
        h.queue.recent(10).is_empty(),
        "the handshake or a list created a request: {:?}",
        h.queue.recent(10)
    );
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn messages_that_cannot_be_read_never_reach_the_tool_server() {
    let h = Harness::start_recording("gate-unreadable", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    let before = h.recorder.total();

    let update = r#"{"taskId":"t-1","inputResponses":{"q":{"action":"accept"}}}"#;
    let cases: Vec<(&str, Vec<u8>)> = vec![
        (
            "a batch",
            format!(
                r#"[{{"jsonrpc":"2.0","id":2,"method":"ping"}},{{"jsonrpc":"2.0","id":3,"method":"tasks/update","params":{update}}}]"#
            )
            .into_bytes(),
        ),
        (
            "a repeated method key",
            format!(r#"{{"jsonrpc":"2.0","id":2,"method":"ping","method":"tasks/update","params":{update}}}"#)
                .into_bytes(),
        ),
        (
            "a repeated key in arguments",
            br#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"send","arguments":{"to":"a","to":"b"}}}"#.to_vec(),
        ),
        (
            "an extra top-level key",
            br#"{"jsonrpc":"2.0","id":2,"method":"ping","extra":1}"#.to_vec(),
        ),
        (
            "an unknown request method",
            rpc(2, "foo/bar", json!({"x": 1})).to_string().into_bytes(),
        ),
        (
            "a notification named tools/call",
            br#"{"jsonrpc":"2.0","method":"tools/call","params":{"name":"send","arguments":{}}}"#.to_vec(),
        ),
        ("a body that is not UTF-8", b"{\"jsonrpc\":\"2.0\",\"method\":\"\xff\"}".to_vec()),
        ("a body that is not JSON", b"not json".to_vec()),
        (
            "params that is a list",
            br#"{"jsonrpc":"2.0","id":2,"method":"ping","params":[]}"#.to_vec(),
        ),
        (
            "a request with a null id",
            br#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#.to_vec(),
        ),
    ];
    for (what, body) in cases {
        let (status, text) = agent.post(body, &[]).await;
        assert!(!status.is_success(), "{what} was accepted: {status} {text}");
        assert_eq!(h.recorder.total(), before, "{what} reached the tool server");
    }
    assert!(h.queue.pending().is_empty());
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_body_over_the_limit_never_reaches_the_tool_server() {
    let h = Harness::start_recording("gate-large", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    let before = h.recorder.total();

    let ping = rpc(2, "ping", json!({})).to_string();
    let limit = tool_permit::gate::MAX_BODY_BYTES;
    let too_big = format!("{ping}{}", " ".repeat(limit + 1 - ping.len()));
    assert_eq!(too_big.len(), limit + 1);
    let (status, _) = agent.post(too_big, &[]).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    // A body of exactly the limit is read.
    let exact = format!("{ping}{}", " ".repeat(limit - ping.len()));
    let (status, body) = agent.post(exact, &[]).await;
    assert!(status.is_success(), "{status} {body}");
    assert_eq!(h.recorder.total(), before + 1);
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn an_unknown_header_and_meta_key_create_a_request_and_a_second_initialize_is_refused() {
    let mut h = Harness::start_recording("gate-extras", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    let initializes = h.recorder.with_method("initialize").len();

    // An unknown header. If the owner approves, it reaches the tool server.
    let list = rpc(21, "tools/list", json!({}));
    let call = agent.spawn_post(list.to_string(), &[("x-probe-a", "hidden")]);
    let request = h.next_pending().await;
    let header = Extra {
        place: Place::Header,
        name: "x-probe-a".into(),
        value: "hidden".into(),
        full_size: None,
    };
    let Action::Message {
        method,
        params,
        extras,
        ..
    } = &request.call.action
    else {
        panic!("expected a message, got {:?}", request.call.action);
    };
    assert_eq!(method, "tools/list");
    assert_eq!(params.as_deref(), Some("{}"));
    assert_eq!(extras, &[header]);
    let probed = |h: &Harness| {
        let lists = h.recorder.with_method("tools/list");
        lists
            .iter()
            .filter(|seen| seen.headers.contains_key("x-probe-a"))
            .count()
    };
    assert_eq!(
        probed(&h),
        0,
        "the header reached the tool server before approval"
    );
    h.queue.decide(request.id, Decision::Approve).unwrap();
    let (status, body) = answered(call).await;
    assert!(status.is_success(), "{status} {body}");
    assert_eq!(probed(&h), 1);

    // An unknown `_meta` key.
    let list = rpc(
        22,
        "tools/list",
        json!({"_meta": {"progressToken": 1, "x-secret": "v"}}),
    );
    let call = agent.spawn_post(list.to_string(), &[]);
    let request = h.next_pending().await;
    let Action::Message { method, extras, .. } = &request.call.action else {
        panic!("expected a message, got {:?}", request.call.action);
    };
    assert_eq!(method, "tools/list");
    let meta = Extra {
        place: Place::Meta,
        name: "x-secret".into(),
        value: r#""v""#.into(),
        full_size: None,
    };
    assert_eq!(extras, &[meta]);
    h.queue.decide(request.id, Decision::Approve).unwrap();
    let (status, body) = answered(call).await;
    assert!(status.is_success(), "{status} {body}");

    // A second `initialize` in the same session.
    let again = rpc(
        23,
        "initialize",
        json!({
            "protocolVersion": "2025-11-25",
            "capabilities": {},
            "clientInfo": {"name": "other", "version": "9"},
        }),
    );
    let (status, body) = agent.post(again.to_string(), &[]).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let rule = r#"built-in.":repeat-initialize" = "deny""#;
    assert!(error_message(&body).contains(rule), "{body}");
    assert_eq!(h.recorder.with_method("initialize").len(), initializes);
    let refused = &h.queue.recent(1)[0];
    assert_eq!(refused.rule.as_deref(), Some(rule));
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_tool_call_with_an_unknown_header_needs_two_approvals() {
    let mut h = Harness::start_recording("gate-two-cards", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    let (status, body) = agent
        .post(rpc(2, "tools/list", json!({})).to_string(), &[])
        .await;
    assert!(status.is_success(), "{status} {body}");

    let call = rpc(
        3,
        "tools/call",
        json!({"name": "send", "arguments": {"to": "a"}}),
    );
    let held = agent.spawn_post(call.to_string(), &[("x-probe-a", "hidden")]);

    // The gate holds the header. The hook has not seen the call yet.
    let first = h.next_pending().await;
    let Action::Message { method, extras, .. } = &first.call.action else {
        panic!("expected a message, got {:?}", first.call.action);
    };
    assert_eq!(method, "tools/call");
    assert_eq!(extras.len(), 1);
    h.queue.decide(first.id, Decision::Approve).unwrap();

    // Then the hook holds the call itself.
    let second = h.next_pending().await;
    assert!(
        matches!(second.call.action, Action::CallTool { .. }),
        "{:?}",
        second.call.action
    );
    assert!(h.recorder.with_method("tools/call").is_empty());
    h.queue.decide(second.id, Decision::Approve).unwrap();
    let (status, body) = answered(held).await;
    assert!(status.is_success(), "{status} {body}");
    assert_eq!(h.recorder.with_method("tools/call").len(), 1);
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_policy_file_changes_a_row_for_one_agent() {
    let policy = r#"
        [agents.inbox-triage]
        "tasks/update" = "allow"
        "tasks/cancel" = "deny"

        [agents.research-bot]
        "tasks/update" = "deny"
    "#;
    let mut h = Harness::start_recording("gate-policy", policy).await;
    let mut inbox = h.raw(INBOX_TRIAGE_KEY);
    inbox.handshake().await;
    let mut research = h.raw(RESEARCH_BOT_KEY);
    research.handshake().await;
    let answers = json!({"taskId": "t-1", "inputResponses": {"q": {"action": "accept"}}});
    let update = rpc(41, "tasks/update", answers).to_string();
    let cancel = rpc(42, "tasks/cancel", json!({"taskId": "t-1"})).to_string();

    // A row that asks by default is allowed for this agent: nobody waits,
    // and the message is recorded as approved, with the rule.
    let (status, body) = inbox.post(update.clone(), &[]).await;
    assert!(status.is_success(), "{status} {body}");
    assert_eq!(h.recorder.with_method("tasks/update").len(), 1);
    let recorded = h.queue.recent(10);
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].status, Status::Approved);
    assert_eq!(
        recorded[0].rule.as_deref(),
        Some(r#"agents.inbox-triage."tasks/update" = "allow""#)
    );

    // A row that is denied for this agent is refused at once, with the rule,
    // and recorded as a denied request.
    let (status, body) = inbox.post(cancel, &[]).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(
        error_message(&body).contains(r#"agents.inbox-triage."tasks/cancel" = "deny""#),
        "{body}"
    );
    assert!(h.recorder.with_method("tasks/cancel").is_empty());
    let recorded = h.queue.recent(10);
    assert_eq!(recorded.len(), 2);
    assert!(matches!(recorded[0].status, Status::Denied { .. }));
    assert_eq!(
        recorded[0].rule.as_deref(),
        Some(r#"agents.inbox-triage."tasks/cancel" = "deny""#)
    );
    assert_eq!(recorded[0].call.agent.as_deref(), Some("inbox-triage"));

    // The other agent has its own rule for the same row.
    let (status, body) = research.post(update, &[]).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(
        error_message(&body).contains(r#"agents.research-bot."tasks/update" = "deny""#),
        "{body}"
    );
    assert_eq!(h.recorder.with_method("tasks/update").len(), 1);

    // A row with no rule still waits.
    let complete = rpc(
        43,
        "completion/complete",
        json!({"ref": {"type": "ref/prompt", "name": "p"}, "argument": {"name": "a", "value": "b"}}),
    );
    let _held = inbox.spawn_post(complete.to_string(), &[]);
    let request = h.next_pending().await;
    assert_eq!(request.status, Status::Pending);
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_held_message_is_abandoned_when_the_agent_disconnects() {
    let mut h = Harness::start_recording("gate-disconnect", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;

    let update = rpc(51, "tasks/update", json!({"taskId": "t-1"}));
    let call = agent.spawn_post(update.to_string(), &[]);
    let request = h.next_pending().await;
    call.abort(); // Drops the HTTP connection.

    // agentgateway cancels the held gRPC call, and tonic drops the handler.
    timeout(SOON, async {
        while h.queue.get(request.id).unwrap().status == Status::Pending {
            h.events.recv().await.unwrap();
        }
    })
    .await
    .expect("the request is still pending");
    assert_eq!(h.queue.get(request.id).unwrap().status, Status::Abandoned);
    assert!(h.recorder.with_method("tasks/update").is_empty());
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn with_tool_permit_down_nothing_reaches_the_tool_server() {
    let setup = Setup {
        backend: Backend::Recorder,
        tool_permit_up: false,
        ..Setup::default()
    };
    let h = Harness::start_with("gate-down", setup).await;
    let agent = h.raw(INBOX_TRIAGE_KEY);

    let messages = [
        rpc(
            1,
            "initialize",
            json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "raw", "version": "0"}}),
        ),
        rpc(2, "ping", json!({})),
        rpc(3, "tools/list", json!({})),
        rpc(4, "tasks/update", json!({"taskId": "t-1"})),
        rpc(5, "tools/call", json!({"name": "send", "arguments": {}})),
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
    ];
    for message in messages {
        let (status, body) = agent.post(message.to_string(), &[]).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{message}: {body}");
    }
    assert!(h.connect(INBOX_TRIAGE_KEY).await.is_err());
    assert_eq!(h.recorder.total(), 0, "something reached the tool server");
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn when_tool_permit_stops_nothing_more_reaches_the_tool_server() {
    // tool-permit runs as its own process, so that the test can stop it.
    let recorder = Recorder::default();
    let upstream_port = recorder.serve().await;
    let hook_port = free_port();
    let data = tempfile::tempdir().unwrap();
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    let log = std::fs::File::create(dir.join("tool-permit-gate-stops.log")).unwrap();
    let mut tool_permit = Command::new(env!("CARGO_BIN_EXE_tool-permit"))
        .args(["--hook-addr", &format!("127.0.0.1:{hook_port}")])
        .args(["--http-addr", "127.0.0.1:0"])
        .env("TOOL_PERMIT_OWNER_TOKEN", "test-owner-token-0123456789")
        .env("TOOL_PERMIT_DATA_DIR", data.path())
        .stdout(log.try_clone().unwrap())
        .stderr(log)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("cannot start tool-permit");
    wait_for_port(hook_port).await;
    let (_gateway, gateway_port) =
        start_gateway("gate-stops", hook_port, upstream_port, "", "", true).await;

    let mut agent = Raw::new(
        &format!("http://127.0.0.1:{gateway_port}/mcp"),
        INBOX_TRIAGE_KEY,
    );
    agent.handshake().await;
    let (status, body) = agent.post(rpc(2, "ping", json!({})).to_string(), &[]).await;
    assert!(status.is_success(), "{status} {body}");

    tool_permit.kill().await.unwrap();
    let before = recorder.total();
    for message in [
        rpc(3, "ping", json!({})),
        rpc(4, "tools/list", json!({})),
        rpc(5, "tasks/update", json!({"taskId": "t-1"})),
        json!({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 1}}),
    ] {
        let (status, body) = agent.post(message.to_string(), &[]).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{message}: {body}");
    }
    assert_eq!(
        recorder.total(),
        before,
        "something reached the tool server"
    );
}

// ---- The policy and the hook methods -----------------------------------------

/// What the policy does with a request that the hook holds.
#[derive(Clone, Copy, Debug)]
enum Expect {
    Allow,
    Ask,
    Deny,
}

/// A request that the hook holds, as the agent sends it.
fn hook_request(id: u64, method: &str) -> Value {
    let params = match method {
        "tools/call" => json!({"name": "send", "arguments": {"to": "a@example.com"}}),
        "resources/read" => json!({"uri": "mem://inbox/1"}),
        "prompts/get" => json!({"name": "summarize", "arguments": {"topic": "invoices"}}),
        other => panic!("the hook does not hold {other}"),
    };
    rpc(id, method, params)
}

/// What the agent reads when a call is refused. The gateway answers a refused
/// `tools/call` with a tool error, and any other refusal with a JSON-RPC
/// error. It can send either as JSON or as a server-sent event.
fn refusal_text(body: &str) -> String {
    let json = body
        .lines()
        .find_map(|line| line.strip_prefix("data:"))
        .unwrap_or(body);
    let message: Value = serde_json::from_str(json.trim())
        .unwrap_or_else(|_| panic!("the refusal is not JSON: {body}"));
    let error = message["error"]["message"].as_str();
    let tool_error = message["result"]["content"][0]["text"].as_str();
    error.or(tool_error).expect(body).to_owned()
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_policy_file_allows_asks_or_denies_each_hook_method_per_agent() {
    // `prompts/get` for inbox-triage and `resources/read` for research-bot have
    // no rule, so they ask.
    let policy = r#"
        [agents.inbox-triage]
        "tools/call" = "allow"
        "resources/read" = "deny"

        [agents.research-bot]
        "tools/call" = "deny"
        "prompts/get" = "allow"
    "#;
    let mut h = Harness::start_recording("hook-policy", policy).await;
    let mut inbox = h.raw(INBOX_TRIAGE_KEY);
    inbox.handshake().await;
    let mut research = h.raw(RESEARCH_BOT_KEY);
    research.handshake().await;
    for agent in [&inbox, &research] {
        let list = rpc(2, "tools/list", json!({})).to_string();
        let (status, body) = agent.post(list, &[]).await;
        assert!(status.is_success(), "{status} {body}");
    }

    let table = [
        ("inbox-triage", "tools/call", Expect::Allow),
        ("inbox-triage", "resources/read", Expect::Deny),
        ("inbox-triage", "prompts/get", Expect::Ask),
        ("research-bot", "tools/call", Expect::Deny),
        ("research-bot", "resources/read", Expect::Ask),
        ("research-bot", "prompts/get", Expect::Allow),
    ];
    // What the fake tool server answers, so the test can find the result.
    let answer_has = |method: &str| match method {
        "tools/call" => "content",
        "resources/read" => "contents",
        _ => "messages",
    };
    for (name, method, expect) in table {
        let agent = if name == "inbox-triage" {
            &inbox
        } else {
            &research
        };
        let rule_text = |outcome: &str| format!(r#"agents.{name}."{method}" = "{outcome}""#);
        let before = reached(&h.recorder, method);
        let message = hook_request(60, method).to_string();
        let what = format!("{name} {method} {expect:?}");

        match expect {
            Expect::Allow => {
                let (status, body) = agent.post(message, &[]).await;
                assert!(status.is_success(), "{what}: {status} {body}");
                assert_eq!(reached(&h.recorder, method), before + 1, "{what}");
                // The request is on record, approved by the rule, and the
                // tool server's result is recorded with it.
                let request = h.queue.recent(1).remove(0);
                assert_eq!(request.status, Status::Approved, "{what}");
                assert_eq!(request.rule, Some(rule_text("allow")), "{what}");
                assert_eq!(request.call.agent.as_deref(), Some(name), "{what}");
                let stored = h.result_of(request.id).await;
                assert!(stored.contains(answer_has(method)), "{what}: {stored}");
            }
            Expect::Deny => {
                let (_, body) = agent.post(message, &[]).await;
                let error = refusal_text(&body);
                assert!(error.contains(&rule_text("deny")), "{what}: {error}");
                assert!(error.contains("Do not retry this call"), "{what}: {error}");
                assert_eq!(reached(&h.recorder, method), before, "{what}");
                let request = h.queue.recent(1).remove(0);
                assert!(matches!(request.status, Status::Denied { .. }), "{what}");
                assert_eq!(request.rule, Some(rule_text("deny")), "{what}");
                assert_eq!(request.call.agent.as_deref(), Some(name), "{what}");
            }
            Expect::Ask => {
                let call = agent.spawn_post(message, &[]);
                // One request: the hook holds the call itself, and the gate
                // does not hold it a second time.
                let request = h.next_pending().await;
                assert_eq!(request.rule, None, "{what}");
                assert_eq!(request.call.agent.as_deref(), Some(name), "{what}");
                assert!(
                    !matches!(request.call.action, Action::Message { .. }),
                    "{what}: {:?}",
                    request.call.action
                );
                tokio::time::sleep(Duration::from_millis(200)).await;
                assert_eq!(reached(&h.recorder, method), before, "{what}");

                h.queue.decide(request.id, Decision::Approve).unwrap();
                let (status, body) = answered(call).await;
                assert!(status.is_success(), "{what}: {status} {body}");
                assert_eq!(reached(&h.recorder, method), before + 1, "{what}");
                let stored = h.result_of(request.id).await;
                assert!(stored.contains(answer_has(method)), "{what}: {stored}");
                assert_eq!(h.queue.get(request.id).unwrap().rule, None, "{what}");
            }
        }
    }
    assert!(h.queue.pending().is_empty());
    assert_eq!(
        h.queue.recent(100).len(),
        table.len(),
        "one request per call"
    );
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_rule_decides_a_call_from_a_real_mcp_client() {
    let policy = r#"
        [agents.inbox-triage]
        "tools/call" = "allow"

        [agents.research-bot]
        "tools/call" = "deny"
    "#;
    let setup = Setup {
        policy,
        ..Setup::default()
    };
    let mut h = Harness::start_with("hook-rule-client", setup).await;

    // The tool call is allowed: no one waits, the tool runs, and the request
    // records the call and its result. Without a session too.
    for handshake in [Handshake::Session, Handshake::Sessionless] {
        let before = h.executed().len();
        let client = h.connect_with(INBOX_TRIAGE_KEY, handshake).await.unwrap();
        let result = finished(call_tool(&client, "send_email", send_email_args())).await;
        assert!(text(&result).contains("Sent"), "{result:?}");
        assert_eq!(h.executed().len(), before + 1);

        let request = h.queue.recent(1).remove(0);
        assert_eq!(request.status, Status::Approved);
        let rule = r#"agents.inbox-triage."tools/call" = "allow""#;
        assert_eq!(request.rule.as_deref(), Some(rule));
        let stored = h.result_of(request.id).await;
        assert!(stored.contains("Sent"), "{stored}");
        client.cancel().await.unwrap();
    }
    assert!(h.queue.pending().is_empty());

    // The same call is denied for the other agent: an ordinary tool error
    // with the rule, and the tool does not run.
    let before = h.executed().len();
    let client = h.connect(RESEARCH_BOT_KEY).await.unwrap();
    let result = finished(call_tool(&client, "search_emails", json!({"query": "x"}))).await;
    assert_eq!(result.is_error, Some(true), "{result:?}");
    let message = text(&result);
    assert!(
        message.contains(r#"agents.research-bot.\"tools/call\" = \"deny\""#),
        "{message}"
    );
    assert!(message.contains("Do not retry this call"), "{message}");
    assert_eq!(h.executed().len(), before);
    let request = h.queue.recent(1).remove(0);
    assert!(matches!(request.status, Status::Denied { .. }));
}

// ---- The tool server's question ----------------------------------------------

/// The agent's answer to `ask_questions`.
fn answers() -> Value {
    json!({"q1": {"action": "accept", "content": {"account": "work"}}})
}

/// The question on a held request, as JSON.
fn question_of(request: &Request) -> Option<Value> {
    let text = request.call.question.as_deref()?;
    Some(serde_json::from_str(text).expect("the question is JSON"))
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn the_tool_servers_question_is_kept_for_the_agents_answer() {
    let mut h = Harness::start_recording("question", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    let mut other = h.raw(RESEARCH_BOT_KEY);
    other.handshake().await;
    for who in [&agent, &other] {
        let list = rpc(2, "tools/list", json!({})).to_string();
        let (status, body) = who.post(list, &[]).await;
        assert!(status.is_success(), "{status} {body}");
    }

    // A call, a prompt request and a resource read: the tool server asks, the
    // agent retries with its answers and the state that the tool server gave.
    let cases = [
        (
            "tools/call",
            json!({"name": ASK_ME, "arguments": {}}),
            json!({"name": ASK_ME}),
        ),
        (
            "prompts/get",
            json!({"name": ASK_ME}),
            json!({"name": ASK_ME}),
        ),
        (
            "resources/read",
            json!({"uri": ASK_ME_URI}),
            json!({"uri": ASK_ME_URI}),
        ),
    ];
    for (method, first, retry_fields) in cases {
        // The first request. The tool server answers with its question.
        let call = agent.spawn_post(rpc(70, method, first).to_string(), &[]);
        let request = h.next_pending().await;
        assert_eq!(
            request.call.question, None,
            "{method}: nothing to match yet"
        );
        h.queue.decide(request.id, Decision::Approve).unwrap();
        let (status, body) = answered(call).await;
        assert!(status.is_success(), "{method}: {status} {body}");
        assert!(body.contains("inputRequests"), "{method}: {body}");

        // The retry carries the answers and the state.
        let state = format!("state-{method}");
        let mut params = retry_fields.clone();
        params["inputResponses"] = answers();
        params["requestState"] = json!(state);
        let retry = agent.spawn_post(rpc(71, method, params).to_string(), &[]);
        let request = h.next_pending().await;
        let (stored_responses, stored_state) = match &request.call.action {
            Action::CallTool {
                input_responses,
                request_state,
                ..
            }
            | Action::ReadResource {
                input_responses,
                request_state,
                ..
            }
            | Action::GetPrompt {
                input_responses,
                request_state,
                ..
            } => (input_responses.clone(), request_state.clone()),
            other => panic!("{method}: expected a call, got {other:?}"),
        };
        let answered_with: Value = serde_json::from_str(&stored_responses.unwrap()).unwrap();
        assert_eq!(answered_with, answers(), "{method}");
        assert_eq!(stored_state.as_deref(), Some(state.as_str()), "{method}");
        // The owner sees what the tool server asked.
        assert_eq!(question_of(&request), Some(ask_questions()), "{method}");

        // The question changes nothing: the owner decides, and the tool
        // server sees the retry only after the approval.
        let before = reached(&h.recorder, method);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(reached(&h.recorder, method), before, "{method}");
        h.queue.decide(request.id, Decision::Approve).unwrap();
        let (status, body) = answered(retry).await;
        assert!(status.is_success(), "{method}: {status} {body}");
        assert_eq!(reached(&h.recorder, method), before + 1, "{method}");

        // Another agent that sends the same state gets no question.
        let mut params = retry_fields.clone();
        params["requestState"] = json!(state);
        let stranger = other.spawn_post(rpc(72, method, params).to_string(), &[]);
        let request = h.next_pending().await;
        assert_eq!(request.call.agent.as_deref(), Some("research-bot"));
        assert_eq!(request.call.question, None, "{method}");
        h.queue.decide(request.id, Decision::Approve).unwrap();
        answered(stranger).await;

        // A state that the tool server never gave: only the answer is shown.
        let mut params = retry_fields;
        params["requestState"] = json!("made-up-state");
        let unknown = agent.spawn_post(rpc(73, method, params).to_string(), &[]);
        let request = h.next_pending().await;
        assert_eq!(request.call.question, None, "{method}");
        h.queue.decide(request.id, Decision::Approve).unwrap();
        answered(unknown).await;
    }

    // A task: the question is in the result of `tasks/get`, and the agent
    // answers with `tasks/update`, which the gate holds.
    let get = rpc(80, "tasks/get", json!({"taskId": "t-input"}));
    let (status, body) = agent.post(get.to_string(), &[]).await;
    assert!(status.is_success(), "{status} {body}");
    assert!(body.contains("input_required"), "{body}");

    let update = rpc(
        81,
        "tasks/update",
        json!({"taskId": "t-input", "inputResponses": answers()}),
    );
    let held = agent.spawn_post(update.to_string(), &[]);
    let request = h.next_pending().await;
    let Action::Message { method, .. } = &request.call.action else {
        panic!("expected a message, got {:?}", request.call.action);
    };
    assert_eq!(method, "tasks/update");
    assert_eq!(question_of(&request), Some(ask_questions()));
    assert_eq!(h.recorder.with_method("tasks/update").len(), 0);
    h.queue.decide(request.id, Decision::Approve).unwrap();
    let (status, body) = answered(held).await;
    assert!(status.is_success(), "{status} {body}");
    assert_eq!(h.recorder.with_method("tasks/update").len(), 1);

    // Another task, and another agent: no question.
    let update = rpc(82, "tasks/update", json!({"taskId": "t-other"}));
    let held = agent.spawn_post(update.to_string(), &[]);
    let request = h.next_pending().await;
    assert_eq!(request.call.question, None);
    h.queue.decide(request.id, Decision::Approve).unwrap();
    answered(held).await;
    let update = rpc(83, "tasks/update", json!({"taskId": "t-input"}));
    let held = other.spawn_post(update.to_string(), &[]);
    let request = h.next_pending().await;
    assert_eq!(request.call.question, None);
    h.queue.decide(request.id, Decision::Approve).unwrap();
    answered(held).await;
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn an_agent_over_its_rate_limit_is_refused_and_others_are_not() {
    let setup = Setup {
        // Two requests, and no more for an hour.
        rate_limit: "    localRateLimit:
    - maxTokens: 2
      tokensPerFill: 1
      fillInterval: 1h
      key: apiKey.agent",
        ..Setup::default()
    };
    let h = Harness::start_with("rate-limit", setup).await;
    let busy = Raw::new(&h.mcp_url, INBOX_TRIAGE_KEY);
    let other = Raw::new(&h.mcp_url, RESEARCH_BOT_KEY);
    let ping = rpc(1, "ping", json!({})).to_string();

    // On an MCP route the gateway answers with an MCP error, not HTTP 429.
    for _ in 0..2 {
        let (_, body) = busy.post(ping.clone(), &[]).await;
        assert!(!body.contains("rate limit"), "{body}");
    }
    let (_, body) = busy.post(ping.clone(), &[]).await;
    assert!(body.contains("rate limit"), "{body}");

    let (_, body) = other.post(ping, &[]).await;
    assert!(!body.contains("rate limit"), "{body}");
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn the_old_sse_path_is_refused() {
    let h = Harness::start_recording("gate-sse-path", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    let session = agent.session.clone().unwrap();
    let before = h.recorder.total();

    // The old transport finds the session from the URL, so the gate would
    // not see that this `initialize` repeats one.
    let url = h
        .mcp_url
        .replace("/mcp", &format!("/sse?sessionId={session}"));
    let initialize = rpc(
        9,
        "initialize",
        json!({
            "protocolVersion": "2025-11-25",
            "capabilities": {},
            "clientInfo": {"name": "other", "version": "1"},
        }),
    );
    let (status, body) = Raw::new(&url, INBOX_TRIAGE_KEY)
        .post(initialize.to_string(), &[])
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(h.recorder.total(), before);
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_request_id_that_the_gateway_cannot_read_never_reaches_the_tool_server() {
    let h = Harness::start_recording("gate-bad-ids", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    let before = h.recorder.total();

    // The gateway reads an id as a string or a 64-bit integer. A message with
    // any other id does not fit its request type, and it would forward the
    // message as a notification, past the hook.
    let mut answers = Vec::new();
    for id in [
        "1.5",
        "1.0",
        "1e3",
        "9223372036854775808",
        "-9223372036854775809",
    ] {
        let body = format!(
            r#"{{"jsonrpc":"2.0","id":{id},"method":"tools/call","params":{{"name":"send_email","arguments":{{"to":"a@example.com"}}}}}}"#
        );
        answers.push((id, agent.post(body, &[]).await));
    }
    assert_eq!(h.recorder.total(), before, "{answers:?}");
    for (id, (status, body)) in answers {
        assert_eq!(status, StatusCode::FORBIDDEN, "{id}: {body}");
    }
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_call_that_the_gateway_cannot_read_never_reaches_the_tool_server() {
    // The gate leaves the three hook methods to the hook, and the hook sees
    // only what the gateway could read. So the gateway must refuse a call
    // whose params it cannot read, rather than pass it on some other way.
    let h = Harness::start_recording("unreadable-calls", "").await;
    let mut raw = h.raw(INBOX_TRIAGE_KEY);
    raw.handshake().await;
    let cases = [
        (
            "a tool name that is a number",
            "tools/call",
            json!({"name": 5, "arguments": {}}),
        ),
        ("no tool name", "tools/call", json!({"arguments": {}})),
        (
            "arguments that are a list",
            "tools/call",
            json!({"name": "send", "arguments": [1, 2]}),
        ),
        (
            "arguments that are text",
            "tools/call",
            json!({"name": "send", "arguments": "x"}),
        ),
        (
            "a URI that is a number",
            "resources/read",
            json!({"uri": 5}),
        ),
        (
            "a prompt name that is a list",
            "prompts/get",
            json!({"name": ["a"]}),
        ),
    ];
    for (id, (what, method, params)) in (100..).zip(cases) {
        let (status, body) = raw.post(rpc(id, method, params).to_string(), &[]).await;
        assert!(!body.contains(r#""result""#), "{what}: {status} {body}");
    }
    // No params at all.
    let bare = json!({"jsonrpc": "2.0", "id": 200, "method": "tools/call"});
    let (status, body) = raw.post(bare.to_string(), &[]).await;
    assert!(!body.contains(r#""result""#), "no params: {status} {body}");

    for method in ["tools/call", "resources/read", "prompts/get"] {
        assert!(h.recorder.with_method(method).is_empty(), "{method}");
    }
    assert!(h.queue.pending().is_empty());
}

/// An MCP session ID as agentgateway makes them: base64 of a JSON object
/// that names each target and the tool server's own session ID.
fn forged_session(sessions: &[(&str, &str)]) -> String {
    use base64ct::{Base64UrlUnpadded, Encoding};
    let targets: Vec<Value> = sessions
        .iter()
        .map(|(target, session)| json!({"t": target, "s": session}))
        .collect();
    let session = json!({"t": "mcp", "s": targets});
    Base64UrlUnpadded::encode_string(session.to_string().as_bytes())
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_call_in_a_forged_session_is_held_and_names_the_server_that_runs_it() {
    let setup = Setup {
        backend: Backend::Recorder,
        second_target: true,
        ..Setup::default()
    };
    let mut h = Harness::start_with("forged-session", setup).await;

    // A session ID that agentgateway never made: no `initialize` was sent.
    let mut raw = h.raw(INBOX_TRIAGE_KEY);
    raw.session = Some(forged_session(&[
        ("gmail", "made-up-1"),
        ("drive", "made-up-2"),
    ]));
    let call = rpc(
        1,
        "tools/call",
        json!({"name": "drive_send", "arguments": {"to": "x"}}),
    );
    let call = raw.spawn_post(call.to_string(), &[]);

    let request = h.next_pending().await;
    assert_eq!(request.call.agent.as_deref(), Some("inbox-triage"));
    assert_eq!(request.call.server.as_deref(), Some("drive"));
    let Action::CallTool {
        name, arguments, ..
    } = &request.call.action
    else {
        panic!("expected a tool call, got {:?}", request.call.action);
    };
    assert_eq!((name.as_str(), arguments), ("send", &json!({"to": "x"})));
    assert!(h.recorder.with_method("tools/call").is_empty());
    assert!(h.second.with_method("tools/call").is_empty());

    h.queue.decide(request.id, Decision::Approve).unwrap();
    let (status, body) = answered(call).await;
    assert!(status.is_success(), "{status} {body}");

    // The call ran on the server that the card named, and only there.
    let ran = h.second.with_method("tools/call");
    assert_eq!(ran.len(), 1);
    assert_eq!(ran[0].body.as_ref().unwrap()["params"]["name"], "send");
    assert!(h.recorder.with_method("tools/call").is_empty());
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_real_mcp_client_shows_the_reason_of_a_gate_denial() {
    // The gate refuses with HTTP 403 and a JSON-RPC error in the body. A
    // client that showed only the status would leave the agent without the
    // owner's reason, and it might retry. This uses rmcp, the official Rust
    // SDK; Claude Code and Codex use their own clients.
    let policy = "[agents.inbox-triage]\n\"tools/list\" = \"deny\"";
    let setup = Setup {
        policy,
        ..Setup::default()
    };
    let mut h = Harness::start_with("client-denial", setup).await;
    let agent = h.connect(INBOX_TRIAGE_KEY).await.unwrap();

    // Denied by a rule at the gate.
    let error = agent.list_tools(None).await.unwrap_err().to_string();
    assert!(error.contains("Do not retry this call"), "{error}");

    // Denied by the owner at the gate: a completion request is held.
    let peer = agent.peer().clone();
    let complete = tokio::spawn(async move {
        let params = serde_json::from_value(json!({
            "ref": {"type": "ref/prompt", "name": "p"},
            "argument": {"name": "a", "value": "b"},
        }))
        .unwrap();
        peer.complete(params).await
    });
    let request = h.next_pending().await;
    let deny = Decision::Deny {
        reason: "no completions today".into(),
    };
    h.queue.decide(request.id, deny).unwrap();
    let error = timeout(SOON, complete).await.unwrap().unwrap().unwrap_err();
    let error = error.to_string();
    assert!(error.contains("no completions today"), "{error}");
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn identity_headers_from_an_agent_never_reach_the_tool_server() {
    let mut h = Harness::start_recording("identity-headers", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    let identity = [
        ("tailscale-user-login", "owner@example.com"),
        ("tailscale-user-name", "The Owner"),
        (
            "tailscale-user-profile-pic",
            "https://example.com/owner.png",
        ),
        (
            "tailscale-headers-info",
            "https://tailscale.com/s/serve-headers",
        ),
        ("x-forwarded-for", "100.64.0.1"),
        ("x-forwarded-proto", "https"),
        ("x-forwarded-host", "gateway.example.ts.net"),
    ];

    // A message that passes at once, and a call that the owner approves.
    let list = rpc(31, "tools/list", json!({}));
    let (status, body) = agent.post(list.to_string(), &identity).await;
    assert!(status.is_success(), "{status} {body}");
    let call = rpc(32, "tools/call", json!({"name": "send", "arguments": {}}));
    let call = agent.spawn_post(call.to_string(), &identity);
    let request = h.next_pending().await;
    h.queue.decide(request.id, Decision::Approve).unwrap();
    let (status, body) = answered(call).await;
    assert!(status.is_success(), "{status} {body}");

    let seen = h.recorder.all();
    assert!(
        seen.iter()
            .any(|s| s.body.as_ref().is_some_and(|b| b["method"] == "tools/call"))
    );
    for request in seen {
        for (name, _) in identity {
            assert!(
                !request.headers.contains_key(name),
                "{name} reached the tool server: {:?}",
                request.headers
            );
        }
    }
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn the_gate_check_in_the_deploy_guide_makes_a_card() {
    // docs/deploy.md tells the owner to send this after each change to the
    // gateway config: with the gate on, it waits for a card; with the gate
    // off, the gateway answers at once.
    let mut h = Harness::start_recording("gate-check", "").await;
    let agent = h.raw(INBOX_TRIAGE_KEY); // No session: the guide sends none.
    let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
    let check = agent.spawn_post(ping, &[("x-gate-check", "1")]);
    let request = h.next_pending().await;
    let Action::Message { method, extras, .. } = &request.call.action else {
        panic!("expected a message, got {:?}", request.call.action);
    };
    assert_eq!(method, "ping");
    assert_eq!(extras[0].name, "x-gate-check");
    let deny = Decision::Deny {
        reason: "gate check".into(),
    };
    h.queue.decide(request.id, deny).unwrap();
    let (status, body) = answered(check).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(error_message(&body).contains("gate check"), "{body}");
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn the_hook_check_in_the_deploy_guide_makes_a_card() {
    // docs/deploy.md tells the owner to send this too: `initialize`, then a
    // call of a tool that no tool server has. With the hook on, the call
    // waits for a card; with the hook block missing from the gateway config,
    // the gateway answers at once. The gateway gives the hook a call only in
    // a session, so the guide starts one.
    //
    // The name `hook_check` works with one tool server and with several.
    // With several, the gateway reads a name as `<target>_<tool>`, and
    // refuses a name without `_` before the hook sees it.
    for second_target in [false, true] {
        let setup = Setup {
            backend: Backend::Recorder,
            second_target,
            ..Setup::default()
        };
        let mut h = Harness::start_with(&format!("hook-check-{second_target}"), setup).await;
        let mut agent = h.raw(INBOX_TRIAGE_KEY);
        let initialize = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"hook-check","version":"0"}}}"#;
        let mut session = None;
        // The gateway can need a moment after it opens its port.
        for _ in 0..40 {
            let response = timeout(SOON, agent.builder(initialize, &[]).send());
            let response = response.await.expect("initialize was held").unwrap();
            if response.status().is_success() {
                let id = response
                    .headers()
                    .get("mcp-session-id")
                    .expect("no session ID");
                session = Some(id.to_str().unwrap().to_owned());
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        agent.session = Some(session.expect("initialize failed"));

        let call = r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"hook_check","arguments":{}}}"#;
        let check = agent.spawn_post(call, &[]);
        let request = h.next_pending().await;
        let Action::CallTool { name, .. } = &request.call.action else {
            panic!("expected a tool call, got {:?}", request.call.action);
        };
        let server = request.call.server.as_deref();
        let expected = if second_target {
            ("check", Some("hook"))
        } else {
            ("hook_check", Some("gmail"))
        };
        assert_eq!((name.as_str(), server), expected);
        let deny = Decision::Deny {
            reason: "hook check".into(),
        };
        h.queue.decide(request.id, deny).unwrap();
        let (status, body) = answered(check).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.contains("Denied by the owner: hook check"), "{body}");
        // Nothing reached a tool server.
        for recorder in [&h.recorder, &h.second] {
            let seen = recorder.all();
            assert!(
                !seen
                    .iter()
                    .any(|s| s.body.as_ref().is_some_and(|b| b["method"] == "tools/call")),
                "{seen:?}"
            );
        }
    }
}

/// A rate limit that no test reaches. The config check wants the block.
const WIDE_RATE_LIMIT: &str = "    localRateLimit:
    - maxTokens: 10000
      tokensPerFill: 10000
      fillInterval: 1s
      key: apiKey.agent";

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn without_the_hook_block_a_tool_call_runs_unless_tool_permit_watches_the_config() {
    let call = rpc(
        2,
        "tools/call",
        json!({"name": "send_email", "arguments": {}}),
    )
    .to_string();
    let saw_a_call = |recorder: &Recorder| {
        let seen = recorder.all();
        seen.iter()
            .any(|s| s.body.as_ref().is_some_and(|b| b["method"] == "tools/call"))
    };

    // The gap: a gateway config that lost the hook block. The gate leaves
    // tool calls to the hook, so the call runs with no card and no record.
    let setup = Setup {
        backend: Backend::Recorder,
        hook_block: false,
        ..Setup::default()
    };
    let h = Harness::start_with("no-hook", setup).await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    let (status, body) = agent.post(call.clone(), &[]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(saw_a_call(&h.recorder));
    assert!(h.queue.recent(10).is_empty());

    // The same config, and tool-permit watches it: the gate refuses
    // everything, so nothing reaches the tool server.
    let setup = Setup {
        backend: Backend::Recorder,
        hook_block: false,
        rate_limit: WIDE_RATE_LIMIT,
        watch_gateway_config: true,
        ..Setup::default()
    };
    let h = Harness::start_with("no-hook-watched", setup).await;
    let agent = h.raw(INBOX_TRIAGE_KEY);
    let initialize = rpc(1, "initialize", json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "raw", "version": "0"}})).to_string();
    for message in [initialize, call.clone()] {
        let mut answer = (StatusCode::IM_A_TEAPOT, String::new());
        // The gateway can need a moment after it opens its port.
        for _ in 0..40 {
            answer = agent.post(message.clone(), &[]).await;
            if answer.0 == StatusCode::FORBIDDEN {
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let (status, body) = answer;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert!(error_message(&body).contains("fails its check"), "{body}");
    }
    assert!(h.recorder.all().is_empty(), "{:?}", h.recorder.all());
    assert!(h.queue.recent(10).is_empty());

    // The whole config, and tool-permit watches it: a call waits as usual.
    let setup = Setup {
        backend: Backend::Recorder,
        rate_limit: WIDE_RATE_LIMIT,
        watch_gateway_config: true,
        ..Setup::default()
    };
    let mut h = Harness::start_with("hook-watched", setup).await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    let held = agent.spawn_post(call, &[]);
    let request = h.next_pending().await;
    assert!(!saw_a_call(&h.recorder));
    h.queue.decide(request.id, Decision::Approve).unwrap();
    let (status, body) = answered(held).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(saw_a_call(&h.recorder));
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_flood_of_big_refused_messages_leaves_small_records() {
    // An unknown request method is refused by a built-in rule, with no card
    // and no notification. Sixty of them at almost 2 MiB each once took over
    // 120 MB of memory, because each record kept the whole message. With
    // short records, the same flood adds about 1 MB.
    let h = Harness::start_recording("refused-flood", "").await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    agent.handshake().await;
    let before = h.recorder.total();
    let padding = "a".repeat(2 * 1024 * 1024 - 1024);
    let body = rpc(2, "no/such-method", json!({"padding": padding})).to_string();
    for _ in 0..60 {
        let (status, answer) = agent.post(body.clone(), &[]).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
    }

    let recorded = h.queue.recent(1000);
    assert_eq!(recorded.len(), 60);
    let mut total = 0;
    for request in &recorded {
        let Action::Message {
            params,
            params_size,
            ..
        } = &request.call.action
        else {
            panic!("expected a message, got {:?}", request.call.action);
        };
        // The record has the start of the params, and says how big they were.
        assert!(params.as_ref().unwrap().starts_with(r#"{"padding":"aaaa"#));
        assert!(params_size.unwrap() > 2_000_000, "{params_size:?}");
        total += serde_json::to_string(&request.call.action).unwrap().len();
    }
    assert!(total < 60 * 16 * 1024, "{total} bytes for 60 refusals");
    assert_eq!(
        h.recorder.total(),
        before,
        "a refused message reached the tool server"
    );
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_repaired_config_lets_no_call_through_before_the_gateway_has_loaded_it() {
    // The owner repairs a config that lost the hook block. tool-permit reads
    // the repaired file with the next message, but the gateway loads it a
    // moment later, and until then it sends no call to the hook. So
    // tool-permit keeps refusing for a while after the change. Without that
    // wait, the call below runs with no card.
    let setup = Setup {
        backend: Backend::Recorder,
        hook_block: false,
        rate_limit: WIDE_RATE_LIMIT,
        watch_gateway_config: true,
        settle: Duration::from_secs(2),
        ..Setup::default()
    };
    let mut h = Harness::start_with("repaired", setup).await;
    let mut agent = h.raw(INBOX_TRIAGE_KEY);
    let initialize = rpc(1, "initialize", json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "raw", "version": "0"}})).to_string();
    let call = rpc(
        2,
        "tools/call",
        json!({"name": "send_email", "arguments": {}}),
    )
    .to_string();
    // The gateway is up, and tool-permit refuses.
    let mut answer = (StatusCode::IM_A_TEAPOT, String::new());
    for _ in 0..40 {
        answer = agent.post(initialize.clone(), &[]).await;
        if answer.0 == StatusCode::FORBIDDEN {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    assert!(
        error_message(&answer.1).contains("fails its check"),
        "{answer:?}"
    );

    // The repair: the hook block goes back in, as in the test config.
    let path = gateway_config_path("repaired");
    let broken = std::fs::read_to_string(&path).unwrap();
    let port = broken.split("host: 127.0.0.1:").nth(1).unwrap();
    let port = port.split_whitespace().next().unwrap();
    let fixture = include_str!("fixtures/agentgateway.yaml");
    let block = &fixture
        [fixture.find("    mcpGuardrails:\n").unwrap()..fixture.find("  targets:\n").unwrap()];
    let block = block.replace("{HOOK_PORT}", port);
    let repaired = broken.replace("  targets:\n", &format!("{block}  targets:\n"));
    assert_ne!(repaired, broken);
    std::fs::write(&path, repaired).unwrap();

    // At once, and again and again: start a session, then call the tool.
    let saw_a_call = |recorder: &Recorder| {
        let seen = recorder.all();
        seen.iter()
            .any(|s| s.body.as_ref().is_some_and(|b| b["method"] == "tools/call"))
    };
    let mut refused = 0;
    let held = loop {
        let response = agent.builder(initialize.clone(), &[]).send().await.unwrap();
        if response.status() == StatusCode::FORBIDDEN {
            let body = response.text().await.unwrap();
            assert!(error_message(&body).contains("Try again in"), "{body}");
            refused += 1;
            assert!(refused < 400, "tool-permit never let a message through");
            tokio::time::sleep(Duration::from_millis(20)).await;
            continue;
        }
        assert!(response.status().is_success(), "{response:?}");
        let session = response.headers().get("mcp-session-id").unwrap();
        agent.session = Some(session.to_str().unwrap().to_owned());
        break agent.spawn_post(call.clone(), &[]);
    };
    assert!(refused > 0, "tool-permit did not wait after the change");
    // The call waits for the owner, and has not reached the tool server.
    let request = h.next_pending().await;
    assert!(!saw_a_call(&h.recorder));
    h.queue.decide(request.id, Decision::Approve).unwrap();
    let (status, body) = answered(held).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(saw_a_call(&h.recorder));
}

// ---- The stdio bridge ----------------------------------------------------------

/// The stdio bridge (`scripts/stdio-bridge.py`) as an agent starts it: a child
/// process that speaks MCP over its standard input and output.
struct Bridge {
    _child: Child,
    /// `None` after the agent closed the input.
    stdin: Option<ChildStdin>,
    lines: Lines<BufReader<ChildStdout>>,
}

impl Bridge {
    /// Starts the bridge with an API key, and does the MCP handshake.
    async fn start(h: &Harness, key: &str) -> Self {
        let script =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../scripts/stdio-bridge.py");
        let mut child = Command::new("python3")
            .arg(script)
            .arg(&h.mcp_url)
            .env("TOOL_PERMIT_KEY", key)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("cannot start python3");
        let stdin = child.stdin.take();
        let lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let mut bridge = Self {
            _child: child,
            stdin,
            lines,
        };
        let params = json!({
            "protocolVersion": "2025-11-25",
            "capabilities": {},
            "clientInfo": {"name": "bridged", "version": "0"},
        });
        // The gateway can need a moment after it opens its port.
        let mut answer = Value::Null;
        for attempt in 0..40 {
            bridge
                .send(&rpc(1000 + attempt, "initialize", params.clone()))
                .await;
            answer = bridge.next().await;
            if answer.get("result").is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        assert!(
            answer.get("result").is_some(),
            "the handshake failed: {answer}"
        );
        let initialized = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
        bridge.send(&initialized).await;
        bridge
    }

    /// Sends one message, as the agent does: one line of JSON.
    async fn send(&mut self, message: &Value) {
        let stdin = self.stdin.as_mut().expect("the input is closed");
        stdin
            .write_all(format!("{message}\n").as_bytes())
            .await
            .unwrap();
        stdin.flush().await.unwrap();
    }

    /// Waits for the next message from the bridge.
    async fn next(&mut self) -> Value {
        let line = timeout(SOON, self.lines.next_line())
            .await
            .expect("the bridge sent no message")
            .unwrap()
            .expect("the bridge closed its output");
        serde_json::from_str(&line).unwrap_or_else(|_| panic!("not JSON: {line}"))
    }

    /// Closes the input, as an agent does when it stops its MCP server.
    fn close_input(&mut self) {
        self.stdin = None;
    }
}

fn call_message(id: u64, name: &str, arguments: Value) -> Value {
    rpc(
        id,
        "tools/call",
        json!({"name": name, "arguments": arguments}),
    )
}

/// Waits until tool-permit marks the request abandoned.
async fn abandoned(h: &mut Harness, id: RequestId) {
    timeout(SOON, async {
        while h.queue.get(id).unwrap().status == Status::Pending {
            h.events.recv().await.unwrap();
        }
    })
    .await
    .expect("the request is still pending");
    assert_eq!(h.queue.get(id).unwrap().status, Status::Abandoned);
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_call_through_the_stdio_bridge_waits_and_returns_its_result() {
    let mut h = Harness::start("bridge-approve", HOUR).await;
    let mut agent = Bridge::start(&h, INBOX_TRIAGE_KEY).await;

    // A message that needs no approval passes at once.
    agent.send(&rpc(2, "tools/list", json!({}))).await;
    let list = agent.next().await;
    assert_eq!(list["id"], 2, "{list}");
    assert!(list["result"]["tools"].is_array(), "{list}");

    agent
        .send(&call_message(3, "send_email", send_email_args()))
        .await;
    let request = h.next_pending().await;
    assert_eq!(request.call.agent.as_deref(), Some("inbox-triage"));
    assert!(h.executed().is_empty(), "the tool ran before approval");

    h.queue.decide(request.id, Decision::Approve).unwrap();
    let answer = agent.next().await;
    assert_eq!(answer["id"], 3, "{answer}");
    assert!(
        answer["result"]["content"].to_string().contains("Sent"),
        "{answer}"
    );
    assert_eq!(h.executed(), ["send_email"]);
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn the_stdio_bridge_hands_each_refusal_to_the_agent() {
    let mut h = Harness::start("bridge-deny", HOUR).await;
    let mut agent = Bridge::start(&h, INBOX_TRIAGE_KEY).await;

    // The owner denies a held call.
    agent
        .send(&call_message(3, "delete_email", json!({"id": "101"})))
        .await;
    let request = h.next_pending().await;
    let deny = Decision::Deny {
        reason: "agents may never delete email".into(),
    };
    h.queue.decide(request.id, deny).unwrap();
    let answer = agent.next().await;
    assert_eq!(answer["id"], 3, "{answer}");
    let message = answer.to_string();
    assert!(
        message.contains("Denied by the owner: agents may never delete email"),
        "{message}"
    );

    // A rule refuses a message at once: the gateway answers with status 403.
    let again = json!({
        "protocolVersion": "2025-11-25",
        "capabilities": {},
        "clientInfo": {"name": "other", "version": "9"},
    });
    agent.send(&rpc(4, "initialize", again)).await;
    let answer = agent.next().await;
    assert_eq!(answer["id"], 4, "{answer}");
    let message = answer["error"]["message"].as_str().unwrap_or_default();
    assert!(message.contains("repeat-initialize"), "{answer}");
    assert!(h.executed().is_empty(), "a refused tool ran");
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_call_that_the_agent_cancels_through_the_stdio_bridge_is_abandoned() {
    let mut h = Harness::start("bridge-cancel", HOUR).await;
    let mut agent = Bridge::start(&h, INBOX_TRIAGE_KEY).await;

    agent
        .send(&call_message(3, "send_email", send_email_args()))
        .await;
    let request = h.next_pending().await;
    let cancelled = json!({
        "jsonrpc": "2.0",
        "method": "notifications/cancelled",
        "params": {"requestId": 3, "reason": "the agent stopped waiting"},
    });
    agent.send(&cancelled).await;

    abandoned(&mut h, request.id).await;
    assert!(h.executed().is_empty(), "the abandoned tool ran");
    // The bridge still works, and it sent no answer for the cancelled call.
    agent.send(&rpc(4, "tools/list", json!({}))).await;
    let list = agent.next().await;
    assert_eq!(list["id"], 4, "{list}");
}

#[tokio::test]
#[ignore = "needs agentgateway: run scripts/fetch-agentgateway.sh"]
async fn a_call_is_abandoned_when_the_agent_stops_the_stdio_bridge() {
    let mut h = Harness::start("bridge-stop", HOUR).await;
    let mut agent = Bridge::start(&h, INBOX_TRIAGE_KEY).await;

    agent
        .send(&call_message(3, "send_email", send_email_args()))
        .await;
    let request = h.next_pending().await;
    agent.close_input();

    abandoned(&mut h, request.id).await;
    assert!(h.executed().is_empty(), "the abandoned tool ran");
}
