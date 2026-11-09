//! The agentgateway ExtMcp hook: a gRPC service that agentgateway calls
//! before each gated MCP request (`CheckRequest`) and after each result
//! (`CheckResponse`).

use std::sync::Arc;
use std::time::Duration;

use prost_types::{Struct, value::Kind};
use serde::Deserialize;
use serde_json::Value;
use tokio::net::TcpListener;
use tonic::transport::server::TcpIncoming;
use tonic::{Request, Response};
use tracing::warn;

use crate::gate::Gate;
use crate::policy::Policy;
use crate::proto::authorization_error::Code;
use crate::proto::ext_mcp_server::{ExtMcp, ExtMcpServer};
use crate::proto::{
    AuthorizationError, McpRequest, McpRequestResult, McpResponse, McpResponseResult, Pass,
    mcp_request_result, mcp_response_result,
};
use crate::queue::{Action, Call, Correlation, Queue, Status};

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
}

impl Hook {
    pub fn new(queue: Queue) -> Self {
        Self { queue }
    }
}

/// Serves the hook and the gate on `listener`. agentgateway calls both on the
/// one address. Returns only on a transport error.
pub async fn serve(
    listener: TcpListener,
    queue: Queue,
    policy: Arc<Policy>,
) -> Result<(), tonic::transport::Error> {
    tonic::transport::Server::builder()
        .add_service(ExtMcpServer::new(Hook::new(queue.clone())))
        .add_service(Gate::new(queue, policy).into_service())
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
        let call = match parse_call(&request) {
            Ok(Some(call)) => call,
            Ok(None) => return Ok(Response::new(pass())),
            Err(reason) => {
                warn!(method = %request.method, %reason, "refused a call that tool-permit cannot read");
                return Ok(Response::new(refuse(Code::Invalid, reason)));
            }
        };

        let result = match self.queue.ask(call).await {
            Status::Approved => pass(),
            status => refuse(
                Code::PermissionDenied,
                not_approved_message(&status, self.queue.max_wait()),
            ),
        };
        Ok(Response::new(result))
    }

    async fn check_response(
        &self,
        response: Request<McpResponse>,
    ) -> Result<Response<McpResponseResult>, tonic::Status> {
        let response = response.into_inner();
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
        Ok(Response::new(McpResponseResult {
            result: Some(mcp_response_result::Result::Pass(Pass {})),
        }))
    }
}

#[derive(Deserialize)]
struct CallToolParams {
    name: String,
    #[serde(default)]
    arguments: Value,
}

#[derive(Deserialize)]
struct ReadResourceParams {
    uri: String,
}

/// Reads the call in a hook request. Returns `None` for methods that
/// tool-permit does not hold.
fn parse_call(request: &McpRequest) -> Result<Option<Call>, String> {
    let params = request.mcp_request.as_deref().unwrap_or(b"null");
    let action = match request.method.as_str() {
        "tools/call" => {
            let params: CallToolParams = serde_json::from_slice(params)
                .map_err(|e| format!("tools/call has invalid params: {e}"))?;
            Action::CallTool {
                name: params.name,
                arguments: params.arguments,
            }
        }
        "resources/read" => {
            let params: ReadResourceParams = serde_json::from_slice(params)
                .map_err(|e| format!("resources/read has invalid params: {e}"))?;
            Action::ReadResource { uri: params.uri }
        }
        _ => return Ok(None),
    };
    let metadata = request.metadata_context.as_ref();
    Ok(Some(Call {
        agent: string_field(metadata, metadata::AGENT),
        server: request.service_names.first().cloned(),
        action,
        correlation: correlation(metadata),
    }))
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
        loop {
            if let Event::Created(id) = events.recv().await.unwrap() {
                return (task, id);
            }
        }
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
    async fn a_tool_call_waits_for_approval() {
        let hook = Hook::new(Queue::new(HOUR));
        let (task, id) = hold(&hook, send_email()).await;

        let request = hook.queue.get(id).unwrap();
        let expected = Call {
            agent: Some("inbox-triage".into()),
            server: Some("gmail".into()),
            action: Action::CallTool {
                name: "send_email".into(),
                arguments: json!({"to": "billing@example.com", "subject": "Re: Invoice"}),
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
        let hook = Hook::new(Queue::new(HOUR));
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
        let hook = Hook::new(Queue::new(12 * HOUR));
        let response = hook.check_request(Request::new(send_email())).await;

        let (code, reason) = refusal(response.unwrap().into_inner());
        assert_eq!(code, Code::PermissionDenied);
        assert!(reason.starts_with("Not approved in time"), "{reason}");
        assert!(reason.contains("12h"), "{reason}");
    }

    #[tokio::test]
    async fn a_resource_read_waits_for_approval() {
        let hook = Hook::new(Queue::new(HOUR));
        let mut read = send_email();
        read.method = "resources/read".into();
        read.mcp_request = Some(br#"{"uri": "gmail://inbox/101"}"#.to_vec());
        let (task, id) = hold(&hook, read).await;

        let action = hook.queue.get(id).unwrap().call.action;
        assert_eq!(
            action,
            Action::ReadResource {
                uri: "gmail://inbox/101".into()
            }
        );
        hook.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_pass(&task.await.unwrap()));
    }

    #[tokio::test]
    async fn other_methods_pass_at_once() {
        let hook = Hook::new(Queue::new(HOUR));
        let mut list = send_email();
        list.method = "tools/list".into();
        list.mcp_request = None;

        let response = hook.check_request(Request::new(list)).await.unwrap();
        assert!(is_pass(response.get_ref()));
        assert!(hook.queue.pending().is_empty());
    }

    #[tokio::test]
    async fn unreadable_params_are_refused() {
        let hook = Hook::new(Queue::new(HOUR));
        let mut broken = send_email();
        broken.mcp_request = Some(b"not json".to_vec());

        let response = hook.check_request(Request::new(broken)).await.unwrap();
        let (code, reason) = refusal(response.into_inner());
        assert_eq!(code, Code::Invalid);
        assert!(reason.contains("tools/call has invalid params"), "{reason}");
        assert!(hook.queue.pending().is_empty());
    }

    #[tokio::test]
    async fn empty_metadata_values_count_as_missing() {
        let hook = Hook::new(Queue::new(HOUR));
        let mut request = send_email();
        request.metadata_context = metadata(&[("agent", ""), ("session", "session-1")]);
        let (_task, id) = hold(&hook, request).await;

        let call = hook.queue.get(id).unwrap().call;
        assert_eq!(call.agent, None);
        assert_eq!(call.correlation, None, "the start time is required");
    }

    #[tokio::test]
    async fn a_call_without_a_session_still_has_a_correlation() {
        let hook = Hook::new(Queue::new(HOUR));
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
    async fn the_result_is_stored_with_its_call() {
        let hook = Hook::new(Queue::new(HOUR));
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
