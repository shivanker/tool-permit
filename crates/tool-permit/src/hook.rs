//! The agentgateway ExtMcp hook: a gRPC service that agentgateway calls
//! before each gated MCP request (`CheckRequest`) and after each result
//! (`CheckResponse`).

use std::sync::Arc;
use std::time::Duration;

use prost_types::{Struct, value::Kind};
use serde::Deserialize;
use serde::de::IgnoredAny;
use serde_json::value::RawValue;
use serde_json::{Map, Value};
use tokio::net::TcpListener;
use tonic::transport::server::TcpIncoming;
use tonic::{Request, Response};
use tracing::warn;

use crate::gate::Gate;
use crate::gateway_config::{self, Watch};
use crate::policy::{HOOK_METHODS, Outcome, Policy};
use crate::proto::authorization_error::Code;
use crate::proto::ext_mcp_server::{ExtMcp, ExtMcpServer};
use crate::proto::{
    AuthorizationError, McpRequest, McpRequestResult, McpResponse, McpResponseResult, Pass,
    mcp_request_result, mcp_response_result,
};
use crate::questions::{Questions, Scope};
use crate::queue::{Action, Call, Correlation, Decision, OverLimit, Queue, Status};

/// The metadata keys that tool-permit reads. The agentgateway config sets
/// them on the processor with CEL expressions:
///
/// ```yaml
/// metadata:
///   agent: 'apiKey.agent'
///   session: 'request.headers["mcp-session-id"]'
///   started: 'string(request.startTime)'
/// ```
pub mod metadata {
    pub const AGENT: &str = "agent";
    pub const SESSION: &str = "session";
    pub const STARTED: &str = "started";
}

pub(crate) const DO_NOT_RETRY: &str = "Do not retry this call. Ask the user how to continue.";

#[derive(Clone)]
pub struct Hook {
    queue: Queue,
    policy: Arc<Policy>,
    questions: Questions,
    gateway_config: Option<Watch>,
}

impl Hook {
    pub fn new(queue: Queue, policy: Arc<Policy>) -> Self {
        Self {
            queue,
            policy,
            questions: Questions::new(),
            gateway_config: None,
        }
    }

    /// Makes the hook refuse every call while the gateway config fails its
    /// check. With the gate block missing, the hook is the only part of
    /// tool-permit that still gets anything.
    pub fn with_gateway_config(mut self, gateway_config: Option<Watch>) -> Self {
        self.gateway_config = gateway_config;
        self
    }

    /// The tool servers' questions that this hook has seen. The gate uses them
    /// too.
    pub fn questions(&self) -> Questions {
        self.questions.clone()
    }

    /// The question that the tool server asked before this call, if the call
    /// retries with a `requestState` that tool-permit saw.
    fn question_for(&self, call: &Call) -> Option<String> {
        let (Action::CallTool { request_state, .. }
        | Action::ReadResource { request_state, .. }
        | Action::GetPrompt { request_state, .. }) = &call.action
        else {
            return None;
        };
        let scope = Scope {
            agent: call.agent.as_deref(),
            session: call.correlation.as_ref().and_then(|c| c.session.as_deref()),
            server: call.server.as_deref(),
        };
        self.questions.for_state(scope, request_state.as_deref()?)
    }
}

/// Serves the hook and the gate on `listener`. agentgateway calls both on the
/// one address. Returns only on a transport error.
///
/// With `gateway_config`, both refuse everything while that file fails its
/// check (see [`crate::gateway_config`]).
pub async fn serve(
    listener: TcpListener,
    queue: Queue,
    policy: Arc<Policy>,
    gateway_config: Option<Watch>,
) -> Result<(), tonic::transport::Error> {
    let hook = Hook::new(queue.clone(), policy.clone()).with_gateway_config(gateway_config.clone());
    let gate = Gate::new(queue, policy, hook.questions()).with_gateway_config(gateway_config);
    tonic::transport::Server::builder()
        .add_service(ExtMcpServer::new(hook))
        .add_service(gate.into_service())
        .serve_with_incoming(TcpIncoming::from(listener))
        .await
}

#[tonic::async_trait]
impl ExtMcp for Hook {
    async fn check_request(
        &self,
        request: Request<McpRequest>,
    ) -> Result<Response<McpRequestResult>, tonic::Status> {
        let request = request.into_inner();
        if let Some(reason) = gateway_config::refusal(self.gateway_config.as_ref()) {
            return Ok(Response::new(refuse(Code::PermissionDenied, reason)));
        }
        let call = match parse_call(&request) {
            Ok(mut call) => {
                // Best effort: it never changes the decision.
                call.question = self.question_for(&call);
                call
            }
            Err(reason) => {
                // The reason can repeat what the agent sent, so it is not
                // logged.
                warn!(method = %request.method, "refused a call that tool-permit cannot read");
                return Ok(Response::new(refuse(Code::Invalid, reason)));
            }
        };

        // The policy decides for the agent and the method. The owner decides
        // only when the outcome is `ask`.
        let verdict = self.policy.decide(call.agent.as_deref(), &request.method);
        let admitted = self.queue.admit(call.agent.as_deref());
        let result = match (verdict.outcome, admitted) {
            (Outcome::Deny, admitted) => {
                let message = denied_by_rule_message(&verdict.rule);
                // The call is refused either way. Over the limit, it is not
                // recorded, so that refused calls cannot fill the history.
                if admitted.is_ok() {
                    // The rule says why. The owner gave no reason.
                    let denied = Decision::Deny {
                        reason: String::new(),
                    };
                    self.queue.record_decided(call, denied, verdict.rule);
                }
                refuse(Code::PermissionDenied, message)
            }
            // Every call that runs must be in the history, so a call that
            // cannot be recorded cannot run.
            (_, Err(limit)) => refuse(Code::PermissionDenied, over_limit_message(&limit)),
            (Outcome::Allow, Ok(())) => {
                // The request records the call, and its result when it comes.
                self.queue
                    .record_decided(call, Decision::Approve, verdict.rule);
                pass()
            }
            (Outcome::Ask, Ok(())) => match self.queue.ask(call).await {
                Status::Approved => pass(),
                status => refuse(
                    Code::PermissionDenied,
                    not_approved_message(&status, self.queue.max_wait()),
                ),
            },
        };
        Ok(Response::new(result))
    }

    async fn check_response(
        &self,
        response: Request<McpResponse>,
    ) -> Result<Response<McpResponseResult>, tonic::Status> {
        let response = response.into_inner();
        // Remember a question that the tool server asks, to show it next to
        // the agent's answer. Best effort: it never changes the answer.
        let agent = string_field(response.metadata_context.as_ref(), metadata::AGENT);
        let session = string_field(response.metadata_context.as_ref(), metadata::SESSION);
        let scope = Scope {
            agent: agent.as_deref(),
            session: session.as_deref(),
            server: response.service_names.first().map(String::as_str),
        };
        self.questions
            .note_result(scope, &response.method, &response.mcp_response);
        // Only a call that tool-permit holds has a request to add the result
        // to. The gateway also sends the results of other methods, for
        // example `tasks/get`.
        if HOOK_METHODS.contains(&response.method.as_str()) {
            let result = String::from_utf8_lossy(&response.mcp_response).into_owned();
            match correlation(response.metadata_context.as_ref()) {
                Some(correlation) => {
                    if self.queue.record_result(&correlation, result).is_none() {
                        warn!(method = %response.method, ?correlation, "a result matches no held call");
                    }
                }
                None => warn!(
                    method = %response.method,
                    "a result has no session ID or start time; check the processor metadata in the agentgateway config"
                ),
            }
        }
        Ok(Response::new(McpResponseResult {
            result: Some(mcp_response_result::Result::Pass(Pass {})),
        }))
    }
}

// The params of the requests that the hook holds. Each struct lists every
// field that the MCP specification gives the request, and refuses any other
// (`deny_unknown_fields`), so the owner sees everything that the tool server
// gets. `_meta` is accepted and ignored here: the gate has looked at it.

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CallToolParams {
    name: String,
    arguments: Option<Map<String, Value>>,
    input_responses: Option<Box<RawValue>>,
    request_state: Option<String>,
    #[serde(rename = "_meta")]
    _meta: Option<IgnoredAny>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReadResourceParams {
    uri: String,
    input_responses: Option<Box<RawValue>>,
    request_state: Option<String>,
    #[serde(rename = "_meta")]
    _meta: Option<IgnoredAny>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GetPromptParams {
    name: String,
    arguments: Option<Map<String, Value>>,
    input_responses: Option<Box<RawValue>>,
    request_state: Option<String>,
    #[serde(rename = "_meta")]
    _meta: Option<IgnoredAny>,
}

/// Reads the call in a hook request. A method that the hook does not model is
/// an error: it is refused, not passed.
fn parse_call(request: &McpRequest) -> Result<Call, String> {
    let params = request.mcp_request.as_deref().unwrap_or(b"null");
    let invalid = |method: &str, e: serde_json::Error| format!("{method} has invalid params: {e}");
    let action = match request.method.as_str() {
        "tools/call" => {
            let params: CallToolParams =
                serde_json::from_slice(params).map_err(|e| invalid("tools/call", e))?;
            Action::CallTool {
                name: params.name,
                arguments: params.arguments.map_or(Value::Null, Value::Object),
                input_responses: input_responses("tools/call", params.input_responses)?,
                request_state: params.request_state,
            }
        }
        "resources/read" => {
            let params: ReadResourceParams =
                serde_json::from_slice(params).map_err(|e| invalid("resources/read", e))?;
            Action::ReadResource {
                uri: params.uri,
                input_responses: input_responses("resources/read", params.input_responses)?,
                request_state: params.request_state,
            }
        }
        "prompts/get" => {
            let params: GetPromptParams =
                serde_json::from_slice(params).map_err(|e| invalid("prompts/get", e))?;
            Action::GetPrompt {
                name: params.name,
                arguments: params.arguments.map_or(Value::Null, Value::Object),
                input_responses: input_responses("prompts/get", params.input_responses)?,
                request_state: params.request_state,
            }
        }
        other => return Err(format!("tool-permit does not handle {other} here")),
    };
    let metadata = request.metadata_context.as_ref();
    Ok(Call {
        agent: string_field(metadata, metadata::AGENT),
        server: request.service_names.first().cloned(),
        action,
        correlation: correlation(metadata),
        question: None,
    })
}

/// The `inputResponses` of a call, as the JSON text that the agent sent. It
/// must be an object.
fn input_responses(method: &str, raw: Option<Box<RawValue>>) -> Result<Option<String>, String> {
    match raw {
        None => Ok(None),
        Some(raw) if raw.get().starts_with('{') => Ok(Some(raw.get().to_owned())),
        Some(_) => Err(format!(
            "{method} has invalid params: inputResponses is not an object"
        )),
    }
}

fn correlation(metadata: Option<&Struct>) -> Option<Correlation> {
    Some(Correlation {
        session: string_field(metadata, metadata::SESSION),
        started: string_field(metadata, metadata::STARTED)?,
    })
}

/// Reads a string from the CEL metadata. agentgateway sends an empty string
/// when an expression has no value, so an empty string becomes `None`.
fn string_field(metadata: Option<&Struct>, key: &str) -> Option<String> {
    match metadata?.fields.get(key)?.kind.as_ref()? {
        Kind::StringValue(value) if !value.is_empty() => Some(value.clone()),
        _ => None,
    }
}

/// What the agent reads when its call is not approved: the owner's reason
/// for a denial, or why nothing was decided.
pub(crate) fn not_approved_message(status: &Status, max_wait: Duration) -> String {
    match status {
        Status::Denied { reason } => denied_message(reason),
        Status::Expired => format!(
            "Not approved in time: the owner did not decide within {}. {DO_NOT_RETRY}",
            humantime::format_duration(max_wait)
        ),
        // `ask` returns only the states above and `Approved`. Fail closed on
        // any other.
        status => format!("Not approved (internal status {status:?}). {DO_NOT_RETRY}"),
    }
}

/// What the agent reads when it has too many requests in the queue.
pub(crate) fn over_limit_message(limit: &OverLimit) -> String {
    format!("Refused: {limit}. {DO_NOT_RETRY}")
}

/// What the agent reads when a rule of the policy refuses its call.
pub(crate) fn denied_by_rule_message(rule: &str) -> String {
    format!("Denied by the owner's policy ({rule}). {DO_NOT_RETRY}")
}

fn denied_message(reason: &str) -> String {
    let reason = reason.trim().trim_end_matches('.');
    if reason.is_empty() {
        format!("Denied by the owner. {DO_NOT_RETRY}")
    } else {
        format!("Denied by the owner: {reason}. {DO_NOT_RETRY}")
    }
}

fn pass() -> McpRequestResult {
    McpRequestResult {
        result: Some(mcp_request_result::Result::Pass(Pass {})),
        ..Default::default()
    }
}

fn refuse(code: Code, reason: String) -> McpRequestResult {
    McpRequestResult {
        result: Some(mcp_request_result::Result::Error(AuthorizationError {
            code: code.into(),
            reason,
            mcp_error: None,
        })),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use prost_types::Value as ProtoValue;
    use serde_json::json;

    use super::*;
    use crate::queue::{Decision, Event, RequestId};

    const HOUR: Duration = Duration::from_secs(3600);
    /// How long a test waits for something that must occur soon.
    const SOON: Duration = Duration::from_secs(10);

    fn metadata(fields: &[(&str, &str)]) -> Option<Struct> {
        let fields = fields.iter().map(|(key, value)| {
            let value = ProtoValue {
                kind: Some(Kind::StringValue(value.to_string())),
            };
            (key.to_string(), value)
        });
        Some(Struct {
            fields: fields.collect(),
        })
    }

    fn gateway_metadata() -> Option<Struct> {
        metadata(&[
            ("agent", "inbox-triage"),
            ("session", "session-1"),
            ("started", "2026-10-15T17:00:00Z"),
        ])
    }

    fn tool_call(params: Value) -> McpRequest {
        McpRequest {
            service_names: vec!["gmail".into()],
            method: "tools/call".into(),
            metadata_context: gateway_metadata(),
            mcp_request: Some(params.to_string().into_bytes()),
            headers: vec![],
        }
    }

    fn send_email() -> McpRequest {
        tool_call(json!({
            "name": "send_email",
            "arguments": {"to": "billing@example.com", "subject": "Re: Invoice"}
        }))
    }

    /// Starts `check_request` in a task, and returns the task and the ID of
    /// the request that it created.
    async fn hold(
        hook: &Hook,
        request: McpRequest,
    ) -> (tokio::task::JoinHandle<McpRequestResult>, RequestId) {
        let mut events = hook.queue.subscribe();
        let task = tokio::spawn({
            let hook = hook.clone();
            async move {
                let response = hook.check_request(Request::new(request)).await;
                response.unwrap().into_inner()
            }
        });
        let created = async {
            loop {
                if let Event::Created(id) = events.recv().await.unwrap() {
                    return id;
                }
            }
        };
        let id = tokio::time::timeout(SOON, created)
            .await
            .expect("the hook answered a call that it must hold");
        (task, id)
    }

    /// Runs `check_request` for a call that the hook must answer at once. If
    /// the hook holds the call instead, the test fails after `SOON` rather
    /// than hanging.
    async fn check(
        hook: &Hook,
        request: McpRequest,
    ) -> Result<Response<McpRequestResult>, tonic::Status> {
        tokio::time::timeout(SOON, hook.check_request(Request::new(request)))
            .await
            .expect("the hook held a call that it must answer at once")
    }

    fn refusal(result: McpRequestResult) -> (Code, String) {
        match result.result {
            Some(mcp_request_result::Result::Error(error)) => (error.code(), error.reason),
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    fn is_pass(result: &McpRequestResult) -> bool {
        matches!(result.result, Some(mcp_request_result::Result::Pass(_)))
    }

    #[tokio::test]
    async fn the_hook_refuses_every_call_while_the_gateway_config_fails_its_check() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("config.yaml");
        let watch = Watch::with_settle(&path, HOUR, Duration::ZERO);
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()))
            .with_gateway_config(Some(watch));

        // A config without the gate block: only the hook still gets calls.
        let mut config: Value = serde_yaml_ng::from_str(gateway_config::SHIPPED).unwrap();
        let policies = config["mcp"]["policies"].as_object_mut().unwrap();
        policies.remove("extAuthz");
        std::fs::write(&path, serde_yaml_ng::to_string(&config).unwrap()).unwrap();

        let result = check(&hook, send_email()).await.unwrap().into_inner();
        let (code, reason) = refusal(result);
        assert_eq!(code, Code::PermissionDenied);
        assert!(reason.contains("fails its check"), "{reason}");
        // No card, and nothing in the history.
        assert!(hook.queue.recent(10).is_empty());

        // A file that passes, but is new to a hook that waits after a change:
        // the gateway may still run the config before it.
        let waiting = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()))
            .with_gateway_config(Some(Watch::new(&path, HOUR)));
        std::fs::write(&path, gateway_config::SHIPPED).unwrap();
        let result = check(&waiting, send_email()).await.unwrap().into_inner();
        let (code, reason) = refusal(result);
        assert_eq!(code, Code::PermissionDenied);
        assert!(reason.contains("Try again in 5 s."), "{reason}");
        assert!(waiting.queue.recent(10).is_empty());

        // The owner repairs the file, and the hook holds calls again.
        std::fs::write(&path, gateway_config::SHIPPED).unwrap();
        let (task, id) = hold(&hook, send_email()).await;
        hook.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_pass(&task.await.unwrap()));
    }

    #[tokio::test]
    async fn a_tool_call_waits_for_approval() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let (task, id) = hold(&hook, send_email()).await;

        let request = hook.queue.get(id).unwrap();
        let expected = Call {
            agent: Some("inbox-triage".into()),
            server: Some("gmail".into()),
            question: None,
            action: Action::CallTool {
                name: "send_email".into(),
                arguments: json!({"to": "billing@example.com", "subject": "Re: Invoice"}),
                input_responses: None,
                request_state: None,
            },
            correlation: Some(Correlation {
                session: Some("session-1".into()),
                started: "2026-10-15T17:00:00Z".into(),
            }),
        };
        assert_eq!(request.call, expected);
        assert!(!task.is_finished());

        hook.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_pass(&task.await.unwrap()));
    }

    #[tokio::test]
    async fn a_denial_gives_the_agent_the_reason() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let (task, id) = hold(&hook, send_email()).await;

        let deny = Decision::Deny {
            reason: "wrong recipient.".into(),
        };
        hook.queue.decide(id, deny).unwrap();

        let (code, reason) = refusal(task.await.unwrap());
        assert_eq!(code, Code::PermissionDenied);
        assert_eq!(
            reason,
            "Denied by the owner: wrong recipient. Do not retry this call. Ask the user how to continue."
        );
    }

    #[tokio::test(start_paused = true)]
    async fn no_decision_denies_the_call_after_the_maximum_wait() {
        let hook = Hook::new(Queue::new(12 * HOUR), Arc::new(Policy::built_in()));
        // The clock is paused, so tokio moves it to the end of the wait.
        let response = hook.check_request(Request::new(send_email())).await;

        let (code, reason) = refusal(response.unwrap().into_inner());
        assert_eq!(code, Code::PermissionDenied);
        assert!(reason.starts_with("Not approved in time"), "{reason}");
        assert!(reason.contains("12h"), "{reason}");
    }

    #[tokio::test]
    async fn a_resource_read_waits_for_approval() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let mut read = send_email();
        read.method = "resources/read".into();
        read.mcp_request = Some(br#"{"uri": "gmail://inbox/101"}"#.to_vec());
        let (task, id) = hold(&hook, read).await;

        let action = hook.queue.get(id).unwrap().call.action;
        assert_eq!(
            action,
            Action::ReadResource {
                uri: "gmail://inbox/101".into(),
                input_responses: None,
                request_state: None,
            }
        );
        hook.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_pass(&task.await.unwrap()));
    }

    #[tokio::test]
    async fn a_method_that_the_hook_does_not_model_is_refused() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        // The gateway config sends the hook only the methods that it holds.
        // If it sends another, nothing may pass unseen.
        for method in ["tools/list", "tasks/get", "tasks/update", "ping", "foo/bar"] {
            let mut other = send_email();
            other.method = method.into();
            other.mcp_request = None;

            let response = check(&hook, other).await.unwrap();
            let (code, reason) = refusal(response.into_inner());
            assert_eq!(code, Code::Invalid, "{method}");
            assert!(reason.contains(method), "{reason}");
        }
        assert!(hook.queue.recent(10).is_empty());
    }

    fn with_params(method: &str, params: &str) -> McpRequest {
        let mut request = send_email();
        request.method = method.into();
        request.mcp_request = Some(params.as_bytes().to_vec());
        request
    }

    #[tokio::test]
    async fn a_prompt_request_waits_for_approval() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let params = r#"{"name": "summarize", "arguments": {"topic": "invoices"}}"#;
        let (task, id) = hold(&hook, with_params("prompts/get", params)).await;

        let action = hook.queue.get(id).unwrap().call.action;
        assert_eq!(
            action,
            Action::GetPrompt {
                name: "summarize".into(),
                arguments: json!({"topic": "invoices"}),
                input_responses: None,
                request_state: None,
            }
        );
        hook.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_pass(&task.await.unwrap()));
    }

    #[tokio::test]
    async fn a_retry_after_a_question_keeps_the_answers_and_the_state_as_sent() {
        // The text of `inputResponses` is kept exactly, even its spacing.
        let answers = r#"{ "q1": {"action": "accept", "content": {"n": 18446744073709551617}} }"#;
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let cases = [
            (
                "tools/call",
                format!(
                    r#"{{"name":"send","arguments":{{"a":1}},"inputResponses":{answers},"requestState":"opaque-1"}}"#
                ),
                Action::CallTool {
                    name: "send".into(),
                    arguments: json!({"a": 1}),
                    input_responses: Some(answers.into()),
                    request_state: Some("opaque-1".into()),
                },
            ),
            (
                "resources/read",
                format!(r#"{{"uri":"mem://a","inputResponses":{answers},"requestState":"s"}}"#),
                Action::ReadResource {
                    uri: "mem://a".into(),
                    input_responses: Some(answers.into()),
                    request_state: Some("s".into()),
                },
            ),
            (
                "prompts/get",
                format!(r#"{{"name":"p","inputResponses":{answers}}}"#),
                Action::GetPrompt {
                    name: "p".into(),
                    arguments: Value::Null,
                    input_responses: Some(answers.into()),
                    request_state: None,
                },
            ),
        ];
        for (method, params, expected) in cases {
            let (_task, id) = hold(&hook, with_params(method, &params)).await;
            assert_eq!(
                hook.queue.get(id).unwrap().call.action,
                expected,
                "{method}"
            );
        }
    }

    #[tokio::test]
    async fn a_field_that_the_hook_does_not_know_is_refused() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let cases = [
            ("an extra field", "tools/call", r#"{"name":"x","extra":1}"#),
            (
                "a task request",
                "tools/call",
                r#"{"name":"x","task":{"ttl":1}}"#,
            ),
            (
                "an extra field",
                "resources/read",
                r#"{"uri":"a","extra":true}"#,
            ),
            (
                "an extra field",
                "prompts/get",
                r#"{"name":"x","extra":null}"#,
            ),
            (
                "a key in other case",
                "tools/call",
                r#"{"name":"x","Arguments":{}}"#,
            ),
            ("no name", "tools/call", r#"{"arguments":{}}"#),
            ("no uri", "resources/read", r#"{}"#),
            (
                "arguments that are a list",
                "tools/call",
                r#"{"name":"x","arguments":[1]}"#,
            ),
            (
                "arguments that are text",
                "prompts/get",
                r#"{"name":"x","arguments":"a"}"#,
            ),
            (
                "answers that are a number",
                "tools/call",
                r#"{"name":"x","inputResponses":5}"#,
            ),
            (
                "answers that are text",
                "resources/read",
                r#"{"uri":"a","inputResponses":"x"}"#,
            ),
            (
                "answers that are a list",
                "prompts/get",
                r#"{"name":"x","inputResponses":[]}"#,
            ),
            (
                "a state that is a number",
                "tools/call",
                r#"{"name":"x","requestState":5}"#,
            ),
            (
                "a state that is an object",
                "tools/call",
                r#"{"name":"x","requestState":{}}"#,
            ),
            ("params that are a list", "tools/call", "[]"),
            ("params that are null", "prompts/get", "null"),
        ];
        for (what, method, params) in cases {
            let response = check(&hook, with_params(method, params)).await.unwrap();
            let (code, reason) = refusal(response.into_inner());
            assert_eq!(code, Code::Invalid, "{what}: {params}");
            assert!(reason.contains(method), "{what}: {reason}");
        }
        // A request without params at all is refused too.
        let mut bare = send_email();
        bare.mcp_request = None;
        let response = check(&hook, bare).await.unwrap();
        assert_eq!(refusal(response.into_inner()).0, Code::Invalid);
        assert!(hook.queue.recent(10).is_empty());
    }

    #[tokio::test]
    async fn meta_is_accepted_and_ignored() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let params = r#"{"name":"send","_meta":{"progressToken":"p1"},"arguments":{"a":1}}"#;
        let (_task, id) = hold(&hook, with_params("tools/call", params)).await;
        let action = hook.queue.get(id).unwrap().call.action;
        let Action::CallTool {
            name, arguments, ..
        } = action
        else {
            panic!("expected a tool call, got {action:?}");
        };
        assert_eq!((name.as_str(), arguments), ("send", json!({"a": 1})));
    }

    #[tokio::test]
    async fn numbers_in_arguments_are_read_exactly() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let params =
            r#"{"name":"set","arguments":{"id":9007199254740993,"ratio":0.9235703739085933}}"#;
        let (_task, id) = hold(&hook, with_params("tools/call", params)).await;
        let Action::CallTool { arguments, .. } = hook.queue.get(id).unwrap().call.action else {
            panic!("expected a tool call");
        };
        assert_eq!(
            serde_json::to_string(&arguments).unwrap(),
            r#"{"id":9007199254740993,"ratio":0.9235703739085933}"#
        );
    }

    #[tokio::test]
    async fn a_flood_of_calls_stops_at_the_pending_limit() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let mut held = Vec::new();
        while hook.queue.admit(Some("inbox-triage")).is_ok() {
            held.push(hold(&hook, send_email()).await);
        }
        let waiting = hook.queue.pending().len();

        let response = check(&hook, send_email()).await;
        let (code, reason) = refusal(response.unwrap().into_inner());
        assert_eq!(code, Code::PermissionDenied);
        assert!(reason.starts_with("Refused: too many requests"), "{reason}");
        assert_eq!(hook.queue.pending().len(), waiting);
    }

    #[tokio::test]
    async fn unreadable_params_are_refused() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let mut broken = send_email();
        broken.mcp_request = Some(b"not json".to_vec());

        let response = check(&hook, broken).await.unwrap();
        let (code, reason) = refusal(response.into_inner());
        assert_eq!(code, Code::Invalid);
        assert!(reason.contains("tools/call has invalid params"), "{reason}");
        assert!(hook.queue.pending().is_empty());
    }

    #[tokio::test]
    async fn empty_metadata_values_count_as_missing() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let mut request = send_email();
        request.metadata_context = metadata(&[("agent", ""), ("session", "session-1")]);
        let (_task, id) = hold(&hook, request).await;

        let call = hook.queue.get(id).unwrap().call;
        assert_eq!(call.agent, None);
        assert_eq!(call.correlation, None, "the start time is required");
    }

    #[tokio::test]
    async fn a_call_without_a_session_still_has_a_correlation() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let mut request = send_email();
        request.metadata_context = metadata(&[("agent", "inbox-triage"), ("started", "t1")]);
        let (_task, id) = hold(&hook, request).await;

        let expected = Correlation {
            session: None,
            started: "t1".into(),
        };
        assert_eq!(hook.queue.get(id).unwrap().call.correlation, Some(expected));
    }

    #[tokio::test]
    async fn a_result_of_another_method_is_not_matched_with_a_call() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let (task, id) = hold(&hook, send_email()).await;
        hook.queue.decide(id, Decision::Approve).unwrap();
        task.await.unwrap();

        // `tasks/get` has the same metadata as the held call. Its result must
        // not become the result of the call.
        let response = |method: &str| McpResponse {
            service_names: vec!["gmail".into()],
            method: method.into(),
            metadata_context: gateway_metadata(),
            mcp_response: br#"{"taskId":"t-1"}"#.to_vec(),
        };
        let reply = hook
            .check_response(Request::new(response("tasks/get")))
            .await;
        assert!(matches!(
            reply.unwrap().into_inner().result,
            Some(mcp_response_result::Result::Pass(_))
        ));
        assert_eq!(hook.queue.get(id).unwrap().result, None);

        hook.check_response(Request::new(response("tools/call")))
            .await
            .unwrap();
        assert!(hook.queue.get(id).unwrap().result.is_some());
    }

    // ---- The policy -----------------------------------------------------------

    fn hook_with(policy: &str) -> Hook {
        let policy = Arc::new(Policy::parse(policy).unwrap());
        Hook::new(Queue::new(HOUR), policy)
    }

    fn result_for(method: &str, started: &str) -> McpResponse {
        McpResponse {
            service_names: vec!["gmail".into()],
            method: method.into(),
            metadata_context: metadata(&[
                ("agent", "inbox-triage"),
                ("session", "session-1"),
                ("started", started),
            ]),
            mcp_response: br#"{"content":[]}"#.to_vec(),
        }
    }

    #[tokio::test]
    async fn a_rule_can_allow_a_call_and_its_result_is_still_recorded() {
        let rule = r#"agents.inbox-triage."tools/call" = "allow""#;
        let hook = hook_with("[agents.inbox-triage]\n\"tools/call\" = \"allow\"");

        // Nobody waits: the answer comes at once.
        let response = check(&hook, send_email()).await;
        assert!(is_pass(response.unwrap().get_ref()));

        // The call is on record: approved, with the rule, and no owner.
        let recorded = hook.queue.recent(10);
        assert_eq!(recorded.len(), 1);
        let request = &recorded[0];
        assert_eq!(request.status, Status::Approved);
        assert_eq!(request.rule.as_deref(), Some(rule));
        assert!(matches!(request.call.action, Action::CallTool { .. }));
        assert!(hook.queue.pending().is_empty());

        // The result is recorded with the call.
        let reply = result_for("tools/call", "2026-10-15T17:00:00Z");
        hook.check_response(Request::new(reply)).await.unwrap();
        let stored = hook.queue.get(request.id).unwrap().result;
        assert_eq!(stored.as_deref(), Some(r#"{"content":[]}"#));
    }

    #[tokio::test]
    async fn a_rule_can_deny_a_call() {
        let rule = r#"defaults."resources/read" = "deny""#;
        let hook = hook_with("[defaults]\n\"resources/read\" = \"deny\"");
        let read = with_params("resources/read", r#"{"uri":"mem://a"}"#);

        let response = check(&hook, read).await.unwrap();
        let (code, reason) = refusal(response.into_inner());
        assert_eq!(code, Code::PermissionDenied);
        assert_eq!(
            reason,
            format!(
                "Denied by the owner's policy ({rule}). Do not retry this call. Ask the user how to continue."
            )
        );

        // The denial is on record, final, with the rule and no owner's reason.
        let recorded = hook.queue.recent(10);
        assert_eq!(recorded.len(), 1);
        assert_eq!(
            recorded[0].status,
            Status::Denied {
                reason: String::new()
            }
        );
        assert_eq!(recorded[0].rule.as_deref(), Some(rule));
        assert!(hook.queue.pending().is_empty());
    }

    /// Calls of 2 MiB: one for each part of a call that can be that big.
    fn big_calls() -> Vec<McpRequest> {
        let long = "a".repeat(2 * 1024 * 1024);
        let answers = format!(r#"{{"name":"t","inputResponses":{{"q":"{long}"}}}}"#);
        [
            (
                "tools/call",
                format!(r#"{{"name":"t","arguments":{{"body":"{long}"}}}}"#),
            ),
            ("tools/call", format!(r#"{{"name":"{long}"}}"#)),
            ("tools/call", answers),
            (
                "tools/call",
                format!(r#"{{"name":"t","requestState":"{long}"}}"#),
            ),
            ("resources/read", format!(r#"{{"uri":"{long}"}}"#)),
            (
                "prompts/get",
                format!(r#"{{"name":"p","arguments":{{"topic":"{long}"}}}}"#),
            ),
        ]
        .into_iter()
        .map(|(method, params)| {
            let mut request = with_params(method, &params);
            // The agent chooses its session ID header.
            request.metadata_context = metadata(&[
                ("agent", "inbox-triage"),
                ("session", &long),
                ("started", "t"),
            ]);
            request
        })
        .collect()
    }

    #[tokio::test]
    async fn a_big_call_that_a_rule_denies_is_recorded_short() {
        let hook = hook_with(
            "[defaults]\n\"tools/call\" = \"deny\"\n\"resources/read\" = \"deny\"\n\"prompts/get\" = \"deny\"",
        );
        let calls = big_calls();
        let count = calls.len() * 5;
        for _ in 0..5 {
            for request in &calls {
                let response = check(&hook, request.clone()).await.unwrap();
                let (code, _) = refusal(response.into_inner());
                assert_eq!(code, Code::PermissionDenied);
            }
        }
        let recorded = hook.queue.recent(1000);
        assert_eq!(recorded.len(), count);
        let mut total = 0;
        for request in recorded {
            let call = &request.call;
            let Action::ShortenedCall { params_size, .. } = &call.action else {
                panic!("expected a shortened call, got {}", call.action.summary());
            };
            assert!(*params_size > 2 * 1024 * 1024);
            total += serde_json::to_string(&call.action).unwrap().len();
            let session = call.correlation.as_ref().and_then(|c| c.session.as_ref());
            total += session.map_or(0, String::len);
        }
        assert!(total < count * 16 * 1024, "{total} bytes");
    }

    #[tokio::test]
    async fn a_big_call_that_waits_or_that_a_rule_allows_is_recorded_whole() {
        let asks = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let allows = hook_with(
            "[defaults]\n\"tools/call\" = \"allow\"\n\"resources/read\" = \"allow\"\n\"prompts/get\" = \"allow\"",
        );
        for request in big_calls() {
            let whole = parse_call(&request).unwrap();

            let (_task, id) = hold(&asks, request.clone()).await;
            assert!(asks.queue.get(id).unwrap().call == whole);

            assert!(is_pass(check(&allows, request).await.unwrap().get_ref()));
            let recorded = allows.queue.recent(1).remove(0);
            assert_eq!(recorded.status, Status::Approved);
            assert!(recorded.call == whole);
        }
    }

    #[tokio::test]
    async fn a_rule_that_asks_leaves_the_decision_to_the_owner() {
        let hook = hook_with("[defaults]\n\"tools/call\" = \"ask\"");
        let (task, id) = hold(&hook, send_email()).await;
        let request = hook.queue.get(id).unwrap();
        assert_eq!(request.status, Status::Pending);
        assert_eq!(request.rule, None, "no rule decided: the owner will");
        hook.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_pass(&task.await.unwrap()));
        assert_eq!(hook.queue.get(id).unwrap().rule, None);
    }

    #[tokio::test]
    async fn the_policy_is_per_agent_and_per_method() {
        let hook = hook_with(
            r#"
            [agents.inbox-triage]
            "tools/call" = "allow"
            "prompts/get" = "deny"

            [agents.research-bot]
            "tools/call" = "deny"
            "#,
        );
        let call_by = |agent: &str, method: &str, params: &str| {
            let mut request = with_params(method, params);
            request.metadata_context =
                metadata(&[("agent", agent), ("session", "s"), ("started", "t")]);
            request
        };
        let tool = r#"{"name":"send"}"#;
        let prompt = r#"{"name":"p"}"#;
        let read = r#"{"uri":"mem://a"}"#;

        let outcome = |response: Result<Response<McpRequestResult>, tonic::Status>| {
            let result = response.unwrap().into_inner();
            (!is_pass(&result)).then(|| refusal(result).0)
        };
        let run = |request: McpRequest| {
            let hook = hook.clone();
            async move { outcome(check(&hook, request).await) }
        };
        // inbox-triage: the tool call is allowed, the prompt is denied.
        assert_eq!(run(call_by("inbox-triage", "tools/call", tool)).await, None);
        let denied = Some(Code::PermissionDenied);
        assert_eq!(
            run(call_by("inbox-triage", "prompts/get", prompt)).await,
            denied
        );
        // research-bot: the same tool call is denied.
        assert_eq!(
            run(call_by("research-bot", "tools/call", tool)).await,
            denied
        );
        // A method with no rule asks, and so does an agent with no name.
        let held = [
            call_by("inbox-triage", "resources/read", read),
            call_by("research-bot", "prompts/get", prompt),
            call_by("", "tools/call", tool),
            call_by("someone-else", "tools/call", tool),
        ];
        for request in held {
            let mut events = hook.queue.subscribe();
            let pending_before = hook.queue.pending().len();
            let asking = hook.clone();
            tokio::spawn(async move { asking.check_request(Request::new(request)).await });
            let created = async {
                loop {
                    if let Event::Created(_) = events.recv().await.unwrap() {
                        break;
                    }
                }
            };
            tokio::time::timeout(SOON, created)
                .await
                .expect("the hook answered a call that it must hold");
            assert_eq!(hook.queue.pending().len(), pending_before + 1);
        }
    }

    // ---- The tool server's questions -----------------------------------------

    const QUESTIONS: &str =
        r#"{"q1":{"method":"elicitation/create","params":{"message":"Which account?"}}}"#;

    /// The result of a tool server that asks for input before it can answer.
    fn input_required(state: &str) -> McpResponse {
        let body = format!(
            r#"{{"resultType":"input_required","inputRequests":{QUESTIONS},"requestState":"{state}"}}"#
        );
        McpResponse {
            service_names: vec!["gmail".into()],
            method: "tools/call".into(),
            metadata_context: gateway_metadata(),
            mcp_response: body.into_bytes(),
        }
    }

    fn retry(state: &str) -> McpRequest {
        let params = format!(
            r#"{{"name":"send_email","inputResponses":{{"q1":{{"action":"accept"}}}},"requestState":"{state}"}}"#
        );
        with_params("tools/call", &params)
    }

    #[tokio::test]
    async fn a_retry_carries_the_question_that_the_tool_server_asked() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let reply = hook
            .check_response(Request::new(input_required("state-1")))
            .await;
        // The answer to the gateway is the same as for any result.
        assert!(matches!(
            reply.unwrap().into_inner().result,
            Some(mcp_response_result::Result::Pass(_))
        ));

        let (task, id) = hold(&hook, retry("state-1")).await;
        let held = hook.queue.get(id).unwrap();
        assert_eq!(held.call.question.as_deref(), Some(QUESTIONS));
        assert!(matches!(
            held.call.action,
            Action::CallTool {
                request_state: Some(_),
                input_responses: Some(_),
                ..
            }
        ));
        // The question changes nothing about the decision.
        hook.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_pass(&task.await.unwrap()));
    }

    #[tokio::test]
    async fn without_a_match_the_call_has_no_question() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        hook.check_response(Request::new(input_required("state-1")))
            .await
            .unwrap();

        // Another state, no state at all, and another agent.
        let (_task, id) = hold(&hook, retry("another-state")).await;
        assert_eq!(hook.queue.get(id).unwrap().call.question, None);
        let (_task, id) = hold(&hook, send_email()).await;
        assert_eq!(hook.queue.get(id).unwrap().call.question, None);
        let mut other = retry("state-1");
        other.metadata_context = metadata(&[("agent", "research-bot"), ("started", "t")]);
        let (_task, id) = hold(&hook, other).await;
        assert_eq!(hook.queue.get(id).unwrap().call.question, None);
    }

    #[tokio::test]
    async fn a_rule_decided_retry_has_the_question_too() {
        let hook = hook_with("[defaults]\n\"tools/call\" = \"allow\"");
        hook.check_response(Request::new(input_required("state-1")))
            .await
            .unwrap();
        check(&hook, retry("state-1")).await.unwrap();
        let recorded = hook.queue.recent(1).remove(0);
        assert_eq!(recorded.status, Status::Approved);
        assert_eq!(recorded.call.question.as_deref(), Some(QUESTIONS));
    }

    #[tokio::test]
    async fn a_result_that_cannot_be_read_still_passes() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        for body in [&b"not json"[..], b"", b"null", b"[1]", b"\xff\xfe"] {
            let mut reply = input_required("s");
            reply.mcp_response = body.to_vec();
            let reply = hook.check_response(Request::new(reply)).await.unwrap();
            assert!(matches!(
                reply.into_inner().result,
                Some(mcp_response_result::Result::Pass(_))
            ));
        }
    }

    #[tokio::test]
    async fn the_result_is_stored_with_its_call() {
        let hook = Hook::new(Queue::new(HOUR), Arc::new(Policy::built_in()));
        let (task, id) = hold(&hook, send_email()).await;
        hook.queue.decide(id, Decision::Approve).unwrap();
        task.await.unwrap();

        let result = r#"{"content":[{"type":"text","text":"Sent"}]}"#;
        let response = McpResponse {
            service_names: vec!["gmail".into()],
            method: "tools/call".into(),
            metadata_context: gateway_metadata(),
            mcp_response: result.as_bytes().to_vec(),
        };
        let reply = hook.check_response(Request::new(response)).await.unwrap();

        assert!(matches!(
            reply.into_inner().result,
            Some(mcp_response_result::Result::Pass(_))
        ));
        assert_eq!(hook.queue.get(id).unwrap().result.as_deref(), Some(result));
    }
}
