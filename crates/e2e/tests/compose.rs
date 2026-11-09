//! End-to-end tests of the docker compose stack (deploy/compose.yaml).
//!
//! An agent calls tools through agentgateway with its API key. The owner
//! decides through the tool-permit HTTP API. The tests see the stack from
//! outside only, as an agent and as the owner do.
//!
//! `scripts/e2e.sh` starts the stack and sets:
//! - `E2E_GATEWAY_URL`: the agentgateway MCP endpoint;
//! - `E2E_API_URL`: the tool-permit approval app;
//! - `E2E_OWNER_TOKEN`: the owner token;
//! - `E2E_AGENT_KEY`: the API key of the agent `e2e-agent`.
//!
//! The tests can run at the same time, because each test finds its own
//! request by a unique value in the tool arguments.

use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::StatusCode;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ClientConfig, ProtocolVersion,
};
use rmcp::service::{RoleClient, RunningService};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::{ServiceError, ServiceExt};
use serde_json::{Value, json};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};

type Agent = RunningService<RoleClient, ClientConfig>;

/// How long a test waits for something that must occur soon.
const SOON: Duration = Duration::from_secs(20);

struct Stack {
    gateway_url: String,
    api_url: String,
    owner_token: String,
    agent_key: String,
    http: reqwest::Client,
}

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| {
        panic!("{name} is not set. Run the end-to-end tests with scripts/e2e.sh.")
    })
}

impl Stack {
    fn from_env() -> Self {
        Self {
            gateway_url: env("E2E_GATEWAY_URL"),
            api_url: env("E2E_API_URL"),
            owner_token: env("E2E_OWNER_TOKEN"),
            agent_key: env("E2E_AGENT_KEY"),
            http: reqwest::Client::new(),
        }
    }

    /// Connects an MCP client to agentgateway with an API key.
    async fn connect(&self, key: &str) -> Result<Agent, String> {
        let config = StreamableHttpClientTransportConfig::with_uri(self.gateway_url.clone())
            .auth_header(key);
        let transport = StreamableHttpClientTransport::from_config(config);
        ClientConfig::default()
            .with_protocol_version(ProtocolVersion::LATEST_WITH_INITIALIZE)
            .serve(transport)
            .await
            .map_err(|e| e.to_string())
    }

    /// Calls the approval API as the owner.
    async fn api(&self, method: reqwest::Method, path: &str, body: Option<Value>) -> Value {
        let mut request = self
            .http
            .request(method, format!("{}{path}", self.api_url))
            .bearer_auth(&self.owner_token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        assert!(response.status().is_success(), "{path}: {response:?}");
        response.json().await.unwrap()
    }

    /// Waits until tool-permit holds a call whose arguments contain `marker`.
    async fn held_call(&self, marker: &str) -> Value {
        timeout(SOON, async {
            loop {
                let pending = self
                    .api(reqwest::Method::GET, "/api/requests?status=pending", None)
                    .await;
                let found =
                    pending.as_array().unwrap().iter().find(|request| {
                        request["action"]["arguments"].to_string().contains(marker)
                    });
                if let Some(request) = found {
                    return request.clone();
                }
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no held call with {marker:?}"))
    }

    async fn decide(&self, id: &Value, decision: &str, body: Value) -> Value {
        let path = format!("/api/requests/{id}/{decision}");
        self.api(reqwest::Method::POST, &path, Some(body)).await
    }

    /// Waits until tool-permit has the tool result of a request.
    async fn result_of(&self, id: &Value) -> Value {
        timeout(SOON, async {
            loop {
                let path = format!("/api/requests/{id}");
                let request = self.api(reqwest::Method::GET, &path, None).await;
                if !request["result"].is_null() {
                    return request["result"].clone();
                }
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("no tool result reached tool-permit")
    }
}

/// A value that no other test uses.
fn unique(name: &str) -> String {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("{name}-{nanos}-{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

/// Calls a tool in a task, so that the test can act while the call is held.
fn call_tool(
    agent: &Agent,
    name: &str,
    arguments: Value,
) -> JoinHandle<Result<CallToolResult, ServiceError>> {
    let peer = agent.peer().clone();
    let params = CallToolRequestParams::new(name.to_owned())
        .with_arguments(arguments.as_object().unwrap().clone());
    tokio::spawn(async move {
        match peer.call_tool_once(params).await? {
            CallToolResponse::Complete(result) => Ok(result),
            other => panic!("expected a complete result, got {other:?}"),
        }
    })
}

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

#[tokio::test]
async fn the_agent_sees_the_demo_tools() {
    let stack = Stack::from_env();
    let agent = stack.connect(&stack.agent_key).await.unwrap();

    let tools = agent.list_all_tools().await.unwrap();
    let mut names: Vec<_> = tools.iter().map(|tool| tool.name.to_string()).collect();
    names.sort();
    assert_eq!(
        names,
        ["delete_email", "read_email", "search_emails", "send_email"]
    );
}

#[tokio::test]
async fn an_approved_call_runs_and_its_result_is_recorded() {
    let stack = Stack::from_env();
    let agent = stack.connect(&stack.agent_key).await.unwrap();
    let subject = unique("approve");

    let args = json!({"to": "sam@example.com", "subject": subject, "body": "Hello"});
    let call = call_tool(&agent, "send_email", args.clone());
    let request = stack.held_call(&subject).await;
    assert_eq!(request["agent"], "e2e-agent");
    assert_eq!(request["server"], "demo-mail");
    assert_eq!(request["status"], "pending");
    assert_eq!(request["action"]["tool"], "send_email");
    // The API sends each argument as its name, its type and its text.
    assert_eq!(
        request["action"]["arguments"],
        json!([
            {"key": "body", "kind": "string", "text": "Hello"},
            {"key": "subject", "kind": "string", "text": subject},
            {"key": "to", "kind": "string", "text": "sam@example.com"},
        ])
    );

    let approved = stack.decide(&request["id"], "approve", json!({})).await;
    assert_eq!(approved["status"], "approved");
    let result = finished(call).await;
    assert_ne!(result.is_error, Some(true), "{result:?}");
    assert!(
        text(&result).contains(&format!("Sent \\\"{subject}\\\"")),
        "{result:?}"
    );

    let stored = stack.result_of(&request["id"]).await;
    assert!(stored.to_string().contains(&subject), "{stored}");
}

#[tokio::test]
async fn a_denied_call_gives_the_agent_the_reason() {
    let stack = Stack::from_env();
    let agent = stack.connect(&stack.agent_key).await.unwrap();
    let id = unique("deny");

    let call = call_tool(&agent, "delete_email", json!({ "id": id }));
    let request = stack.held_call(&id).await;
    let reason = json!({"reason": "agents may not delete email"});
    let denied = stack.decide(&request["id"], "deny", reason).await;
    assert_eq!(denied["status"], "denied");

    let result = finished(call).await;
    assert_eq!(result.is_error, Some(true), "{result:?}");
    let message = text(&result);
    assert!(
        message.contains("Denied by the owner: agents may not delete email"),
        "{message}"
    );
}

#[tokio::test]
async fn an_agent_key_cannot_use_the_approval_api() {
    let stack = Stack::from_env();
    let response = stack
        .http
        .get(format!("{}/api/requests", stack.api_url))
        .bearer_auth(&stack.agent_key)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_wrong_agent_key_cannot_reach_the_tools() {
    let stack = Stack::from_env();
    assert!(stack.connect("tp_not-a-key").await.is_err());
}

#[tokio::test]
async fn the_image_serves_the_web_app() {
    let stack = Stack::from_env();
    for path in ["/", "/requests/1"] {
        let response = stack
            .http
            .get(format!("{}{path}", stack.api_url))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        let html = response.text().await.unwrap();
        assert!(html.contains("<div id=\"root\">"), "{path}: {html}");
    }
}
