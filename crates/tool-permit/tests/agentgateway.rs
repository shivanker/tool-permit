//! End-to-end tests with the pinned agentgateway release.
//!
//! Each test starts, on localhost:
//! - a fake Gmail MCP server (the upstream tool server),
//! - the tool-permit hook,
//! - an agentgateway process with `fixtures/agentgateway.yaml`,
//! - an MCP client that acts as the agent.
//!
//! The tests need the agentgateway binary, so they are ignored by default.
//! Run `scripts/fetch-agentgateway.sh` (or set `AGENTGATEWAY_BIN`), then
//! `cargo test -- --include-ignored`. The gateway logs go to
//! `target/tmp/agentgateway-<test>.log`.

use std::net::TcpListener as StdTcpListener;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ClientConfig, ProtocolVersion,
};
use rmcp::schemars::JsonSchema;
use rmcp::service::{ClientLifecycleMode, ClientServiceExt, Peer, RoleClient, RunningService};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use rmcp::{ServiceError, ServiceExt, tool, tool_router};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::process::{Child, Command};
use tokio::sync::broadcast;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tool_permit::hook;
use tool_permit::queue::{Action, Decision, Event, Queue, Request, RequestId, Status};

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

// ---- The fake Gmail MCP server -------------------------------------------

/// Records the tools that ran, so a test can prove that a call did not run.
type Executed = Arc<Mutex<Vec<String>>>;

#[derive(Clone)]
struct FakeGmail {
    executed: Executed,
}

#[derive(Deserialize, JsonSchema)]
struct SearchArgs {
    query: String,
}

#[derive(Deserialize, JsonSchema)]
struct SendArgs {
    to: String,
    subject: String,
    #[allow(dead_code)]
    body: String,
}

#[derive(Deserialize, JsonSchema)]
struct DeleteArgs {
    id: String,
}

#[tool_router(server_handler)]
impl FakeGmail {
    #[tool(description = "Search the mailbox")]
    async fn search_emails(&self, Parameters(args): Parameters<SearchArgs>) -> String {
        self.ran("search_emails");
        format!("2 results for {:?}", args.query)
    }

    #[tool(description = "Send an email")]
    async fn send_email(&self, Parameters(args): Parameters<SendArgs>) -> String {
        self.ran("send_email");
        format!("Sent {:?} to {}", args.subject, args.to)
    }

    #[tool(description = "Delete an email")]
    async fn delete_email(&self, Parameters(args): Parameters<DeleteArgs>) -> String {
        self.ran("delete_email");
        format!("Deleted {}", args.id)
    }
}

impl FakeGmail {
    fn ran(&self, tool: &str) {
        self.executed.lock().unwrap().push(tool.to_owned());
    }
}

/// Serves the fake Gmail server over streamable HTTP. Returns its port.
async fn serve_fake_gmail(executed: Executed) -> u16 {
    let service = StreamableHttpService::new(
        move || {
            Ok(FakeGmail {
                executed: executed.clone(),
            })
        },
        LocalSessionManager::default().into(),
        StreamableHttpServerConfig::default(),
    );
    let router = axum::Router::new().nest_service("/mcp", service);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    port
}

// ---- The test harness ----------------------------------------------------

struct Harness {
    queue: Queue,
    events: broadcast::Receiver<Event>,
    executed: Executed,
    mcp_url: String,
    _gateway: Child,
}

impl Harness {
    async fn start(test: &str, max_wait: Duration) -> Self {
        let executed = Executed::default();
        let upstream_port = serve_fake_gmail(executed.clone()).await;

        let queue = Queue::new(max_wait);
        let events = queue.subscribe();
        let hook_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hook_port = hook_listener.local_addr().unwrap().port();
        tokio::spawn(hook::serve(hook_listener, queue.clone()));

        let gateway_port = free_port();
        let config = include_str!("fixtures/agentgateway.yaml")
            .replace("{GATEWAY_PORT}", &gateway_port.to_string())
            .replace("{HOOK_PORT}", &hook_port.to_string())
            .replace("{UPSTREAM_PORT}", &upstream_port.to_string());
        let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
        let config_path = dir.join(format!("agentgateway-{test}.yaml"));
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

        Self {
            queue,
            events,
            executed,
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
        let connected = match handshake {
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
        };
        connected.map_err(|e| e.to_string())
    }

    /// Waits for the next request that tool-permit holds.
    async fn next_pending(&mut self) -> Request {
        let id = timeout(SOON, async {
            loop {
                if let Event::Created(id) = self.events.recv().await.unwrap() {
                    return id;
                }
            }
        })
        .await
        .expect("no call reached tool-permit");
        self.queue.get(id).unwrap()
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
