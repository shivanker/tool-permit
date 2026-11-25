//! The gate: the front door for every message that an agent sends through
//! agentgateway.
//!
//! agentgateway's hook ([`crate::hook`]) sees only `tools/call`,
//! `resources/read` and `prompts/get`, before they run. agentgateway's
//! `extAuthz` policy sees every HTTP request, after the API key check. It
//! holds the request until the service answers, gets the whole body, and
//! refuses the request if the service is down. The gate is that service. It
//! speaks Envoy's `ext_authz` protocol (`Authorization/Check`) on the same
//! port as the hook.
//!
//! For each HTTP request the gate reads the message strictly, works out its
//! key (see [`crate::policy`]), and asks the policy what to do:
//!
//! - `allow`: answer OK at once. If a built-in rule allows the message,
//!   nothing is recorded, because the built-in rules allow only protocol
//!   chatter. If a rule in the policy file allows it, the message is
//!   recorded as approved, with the rule, as the hook records the calls
//!   that a rule allows.
//! - `ask`: hold the request in the queue until the owner decides.
//! - `deny`: record a finished, denied request and refuse at once.
//!
//! Anything that the gate cannot read is refused. In particular, it refuses
//! a body that agentgateway and the tool server could read in different ways:
//! one that is not UTF-8, is not one JSON object, has a repeated key at any
//! depth, or has keys that no JSON-RPC message has.
//!
//! agentgateway removes the agent's API key (the `authorization` header)
//! after its key check, so the gate does not get it. If an `authorization`
//! header still arrives, for example a second one, the gate drops it before
//! it reads anything else, so it is never stored or logged.
//!
//! The agentgateway config for the gate is in `deploy/agentgateway/config.yaml`:
//!
//! ```yaml
//! extAuthz:
//!   host: tool-permit:7301
//!   failureMode: deny
//!   protocol:
//!     grpc:
//!       metadata:
//!         tool-permit: '{"agent": apiKey.agent}'
//!   includeRequestBody:
//!     maxRequestBytes: 2097152
//!     packAsBytes: true
//!   policies:
//!     http:
//!       requestTimeout: 12h5m
//! ```

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::Arc;

use serde::Deserialize;
use serde::de::{self, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::value::RawValue;
use serde_json::{Map, Number, Value, json};
use tonic::{Request, Response};
use tracing::warn;

use crate::gateway_config::{self, Watch};
use crate::hook::{DO_NOT_RETRY, denied_by_rule_message, not_approved_message, over_limit_message};
use crate::policy::{HOOK_METHODS, Outcome, Policy, Verdict, key};
use crate::proto::envoy::service::auth::v3::authorization_server::{
    Authorization, AuthorizationServer,
};
use crate::proto::envoy::service::auth::v3::check_response::HttpResponse;
use crate::proto::envoy::service::auth::v3::{
    CheckRequest, CheckResponse, DeniedHttpResponse, attribute_context,
};
use crate::proto::envoy::service::common::v3::{
    HeaderValue, HeaderValueOption, HttpStatus, Metadata, Status as RpcStatus, StatusCode,
};
use crate::questions::{Questions, Scope};
use crate::queue::{Action, Call, Decision, Extra, Place, Queue, Status};

/// Where the gateway config puts the values that tool-permit reads. The
/// `extAuthz` metadata entry must be a CEL map:
/// `tool-permit: '{"agent": apiKey.agent}'`.
pub mod metadata {
    pub const NAMESPACE: &str = "tool-permit";
    pub const AGENT: &str = "agent";
}

/// The one path where agents reach the gateway. agentgateway also serves the
/// old SSE transport at `/sse`, which finds the session from the URL and not
/// from the `mcp-session-id` header, so the gate could not see that a message
/// belongs to an existing session. No current client uses it.
const MCP_PATH: &str = "/mcp";

/// The biggest request body that agentgateway accepts for an MCP message
/// (its own limit, 2 MiB). The config sets `maxRequestBytes` to this, so
/// agentgateway answers 413 to a bigger body. The gate checks it again.
pub const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;

/// The biggest gRPC message that the gate accepts: the body, and room for
/// the headers. tonic's default of 4 MiB is enough today, but the limit
/// must stay above the body limit, so say so.
const MAX_MESSAGE_BYTES: usize = MAX_BODY_BYTES + 1024 * 1024;
const _: () = assert!(MAX_MESSAGE_BYTES > MAX_BODY_BYTES);

/// The JSON-RPC error code in a refusal. The range -32000 to -32099 is for
/// errors that an implementation defines.
const REFUSED_CODE: i32 = -32001;

/// The `google.rpc.Code` for `PERMISSION_DENIED`.
const RPC_PERMISSION_DENIED: i32 = 7;

/// The `_meta` keys that MCP defines, or that carry tracing. Any other key
/// is an extra: it is a way to send data to the tool server.
const KNOWN_META: [&str; 14] = [
    "progressToken",
    "traceparent",
    "tracestate",
    "baggage",
    "io.modelcontextprotocol/protocolVersion",
    "io.modelcontextprotocol/clientInfo",
    "io.modelcontextprotocol/clientCapabilities",
    // Bookkeeping that Claude Code 2.1 adds to each tool call.
    "claudecode/toolUseId",
    // Bookkeeping that Codex 0.167 adds to each tool call.
    "callId",
    "itemId",
    "sessionId",
    "threadId",
    "windowId",
    "x-codex-turn-metadata",
];

/// A `_meta` key that sets the log level, like `logging/setLevel`.
const LOG_LEVEL_META: &str = "io.modelcontextprotocol/logLevel";

/// The HTTP headers that an MCP client or a proxy in front of the gateway
/// sends. Any other header is an extra.
///
/// The names are exact on purpose. A tool server behind a proxy can trust a
/// header that names the caller, so an agent that sends one must not get it
/// through unseen. The ones that `tailscale serve` and common proxies add
/// (`tailscale-user-*`, `x-forwarded-*`) are on the list, so that they do not
/// make a card for every call, and the gateway config removes them before any
/// tool server sees them (`requestHeaderModifier`). Any other, such as
/// `x-forwarded-user`, is an extra. `cookie` is not on the list either.
///
/// `authorization` is not on the list: agentgateway removes the API key, and
/// the gate drops any `authorization` header before it looks at the others.
const KNOWN_HEADERS: [&str; 28] = [
    "host",
    "content-type",
    "content-length",
    "accept",
    "accept-encoding",
    "accept-language",
    "user-agent",
    "connection",
    "mcp-session-id",
    "mcp-protocol-version",
    "mcp-method",
    "mcp-name",
    "last-event-id",
    "x-request-id",
    "traceparent",
    "tracestate",
    "baggage",
    // Added by proxies.
    "x-forwarded-for",
    "x-forwarded-proto",
    "x-forwarded-host",
    // Added by `tailscale serve`.
    "tailscale-user-login",
    "tailscale-user-name",
    "tailscale-user-profile-pic",
    "tailscale-headers-info",
    // Added by browsers and by Node's fetch.
    "sec-fetch-dest",
    "sec-fetch-mode",
    "sec-fetch-site",
    "sec-fetch-user",
];

/// Headers that can hold a credential. If one of them is an extra, the owner
/// sees its name but not its value.
const SECRET_HEADERS: [&str; 2] = ["cookie", "proxy-authorization"];

const HIDDEN: &str = "(value not shown)";

/// The `ext_authz` service. Clones share the same queue and policy.
#[derive(Clone)]
pub struct Gate {
    queue: Queue,
    policy: Arc<Policy>,
    questions: Questions,
    gateway_config: Option<Watch>,
}

impl Gate {
    pub fn new(queue: Queue, policy: Arc<Policy>, questions: Questions) -> Self {
        Self {
            queue,
            policy,
            questions,
            gateway_config: None,
        }
    }

    /// Makes the gate refuse every message while the gateway config fails
    /// its check. The gate lets through the calls that the hook holds, so it
    /// must know that the gateway sends them to the hook.
    pub fn with_gateway_config(mut self, gateway_config: Option<Watch>) -> Self {
        self.gateway_config = gateway_config;
        self
    }

    /// The gRPC service, to add to a tonic server.
    pub fn into_service(self) -> AuthorizationServer<Gate> {
        AuthorizationServer::new(self).max_decoding_message_size(MAX_MESSAGE_BYTES)
    }

    /// Decides what to do with a message that the gate has read.
    async fn decide(&self, incoming: Incoming) -> Reply {
        let agent = incoming.agent.as_deref();
        let policy = &self.policy;

        // The outcome of each thing that the message is, and each extra
        // that it carries. The strictest one decides.
        let mut verdicts = Vec::new();
        if !incoming.held_by_hook {
            verdicts.push(policy.decide(agent, &incoming.key));
        }
        if incoming.sets_log_level {
            verdicts.push(policy.decide(agent, "logging/setLevel"));
        }
        if incoming.unknown_meta {
            verdicts.push(policy.decide(agent, key::UNKNOWN_META));
        }
        if incoming.unknown_header {
            verdicts.push(policy.decide(agent, key::UNKNOWN_HEADER));
        }
        // A rule in the policy file that lets the message through. The
        // owner chose to skip the card, so the message goes in the history.
        let file_rule = verdicts
            .iter()
            .find(|verdict| !verdict.is_built_in())
            .map(|verdict| verdict.rule.clone());
        let Some(decisive) = strictest(verdicts) else {
            return Reply::Allow; // The hook holds it, and it has no extras.
        };

        let id = incoming.id.clone();
        // The question that the tool server asked before this answer, if
        // tool-permit saw it. Best effort: it never changes the outcome.
        let question = incoming.task_id.as_deref().and_then(|task| {
            let scope = Scope {
                agent,
                session: incoming.session.as_deref(),
                server: None,
            };
            self.questions.for_task(scope, task)
        });
        match decisive.outcome {
            Outcome::Allow => {
                let Some(rule) = file_rule else {
                    return Reply::Allow;
                };
                // Every message that a rule lets through must be in the
                // history, so one that cannot be recorded cannot pass.
                if let Err(limit) = self.queue.admit(agent) {
                    let message = over_limit_message(&limit);
                    return Reply::Deny { id, message };
                }
                self.queue
                    .record_decided(incoming.into_call(question), Decision::Approve, rule);
                Reply::Allow
            }
            Outcome::Deny => {
                let message = denied_by_rule_message(&decisive.rule);
                // The rule says why. The owner gave no reason.
                let denied = Decision::Deny {
                    reason: String::new(),
                };
                // Refused either way. Over the limit it is not recorded, so
                // that refused messages cannot fill the history.
                if self.queue.admit(agent).is_ok() {
                    self.queue
                        .record_decided(incoming.into_call(question), denied, decisive.rule);
                }
                Reply::Deny { id, message }
            }
            Outcome::Ask => {
                if let Err(limit) = self.queue.admit(agent) {
                    let message = over_limit_message(&limit);
                    return Reply::Deny { id, message };
                }
                match self.queue.ask(incoming.into_call(question)).await {
                    Status::Approved => Reply::Allow,
                    status => Reply::Deny {
                        id,
                        message: not_approved_message(&status, self.queue.max_wait()),
                    },
                }
            }
        }
    }
}

#[tonic::async_trait]
impl Authorization for Gate {
    async fn check(
        &self,
        request: Request<CheckRequest>,
    ) -> Result<Response<CheckResponse>, tonic::Status> {
        // Never log the request: it holds the agent's API key.
        let reply = match read(request.into_inner()) {
            Ok(incoming) => match gateway_config::refusal(self.gateway_config.as_ref()) {
                Some(message) => Reply::Deny {
                    id: incoming.id,
                    message,
                },
                None => self.decide(incoming).await,
            },
            Err(refusal) => {
                warn!(reason = %refusal.reason, "refused a message that tool-permit cannot read");
                Reply::Deny {
                    id: refusal.id,
                    message: format!(
                        "tool-permit refused this message because it cannot read it: {}. {DO_NOT_RETRY}",
                        refusal.reason
                    ),
                }
            }
        };
        Ok(Response::new(reply.into_response()))
    }
}

/// The first verdict with the strictest outcome.
fn strictest(verdicts: Vec<Verdict>) -> Option<Verdict> {
    let mut decisive: Option<Verdict> = None;
    for verdict in verdicts {
        if decisive
            .as_ref()
            .is_none_or(|best| verdict.outcome > best.outcome)
        {
            decisive = Some(verdict);
        }
    }
    decisive
}

// ---- Answers ---------------------------------------------------------------

/// What the gate tells agentgateway.
enum Reply {
    /// Let the request through, unchanged.
    Allow,
    /// Refuse it with HTTP 403 and a JSON-RPC error for the agent.
    Deny { id: Value, message: String },
}

impl Reply {
    fn into_response(self) -> CheckResponse {
        match self {
            Reply::Allow => CheckResponse {
                status: Some(RpcStatus {
                    code: 0,
                    ..Default::default()
                }),
                ..Default::default()
            },
            Reply::Deny { id, message } => {
                let body = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": {"code": REFUSED_CODE, "message": message},
                });
                CheckResponse {
                    status: Some(RpcStatus {
                        code: RPC_PERMISSION_DENIED,
                        message: "denied by tool-permit".into(),
                        details: vec![],
                    }),
                    http_response: Some(HttpResponse::DeniedResponse(DeniedHttpResponse {
                        status: Some(HttpStatus {
                            code: StatusCode::Forbidden.into(),
                        }),
                        headers: vec![HeaderValueOption {
                            header: Some(HeaderValue {
                                key: "content-type".into(),
                                value: "application/json".into(),
                                raw_value: vec![],
                            }),
                            ..Default::default()
                        }],
                        body: body.to_string(),
                    })),
                    ..Default::default()
                }
            }
        }
    }
}

// ---- Reading a message -----------------------------------------------------

/// What the gate learned from one HTTP request.
#[derive(Debug)]
struct Incoming {
    /// The agent, from the API key.
    agent: Option<String>,
    /// The policy key: the method name, or `:stream`, `:reply` and so on.
    key: String,
    /// The JSON-RPC `id` for the error body: the message's `id`, or `null`.
    id: Value,
    /// The raw JSON text of `params`, `result` or `error`.
    params: Option<String>,
    /// For a reply: `result` or `error`.
    part: Option<&'static str>,
    /// The MCP session, from the `mcp-session-id` header.
    session: Option<String>,
    /// The task that a `tasks/update` answers, for its question.
    task_id: Option<String>,
    /// The unknown `_meta` entries, the log-level entry, and the unknown
    /// headers.
    extras: Vec<Extra>,
    /// A request that the hook holds (see [`HOOK_METHODS`]), so the gate
    /// does not apply the policy for the method.
    held_by_hook: bool,
    /// `_meta` sets the log level.
    sets_log_level: bool,
    unknown_meta: bool,
    unknown_header: bool,
}

impl Incoming {
    fn into_call(self, question: Option<String>) -> Call {
        Call {
            agent: self.agent,
            server: None,
            action: Action::Message {
                method: self.key,
                params: self.params,
                extras: self.extras,
                id: (!self.id.is_null()).then(|| self.id.to_string()),
                part: self.part.map(str::to_owned),
                session: self.session,
                // The queue cuts the record of a refusal short.
                params_size: None,
                id_size: None,
                extras_omitted: 0,
            },
            correlation: None,
            question,
        }
    }
}

/// A message that the gate cannot read.
#[derive(Debug)]
struct Refusal {
    id: Value,
    /// Why, for the agent and the log. It never repeats what the agent sent.
    reason: String,
}

impl Refusal {
    fn new(reason: impl Into<String>) -> Self {
        Self {
            id: Value::Null,
            reason: reason.into(),
        }
    }
}

/// Reads one `ext_authz` check.
fn read(check: CheckRequest) -> Result<Incoming, Refusal> {
    let attributes = check
        .attributes
        .ok_or_else(|| Refusal::new("the check has no attributes"))?;
    let agent = agent_of(attributes.metadata_context.as_ref());
    let http = attributes
        .request
        .and_then(|request| request.http)
        .ok_or_else(|| Refusal::new("the check has no HTTP request"))?;
    let attribute_context::HttpRequest {
        method,
        path,
        headers,
        size,
        body,
        raw_body,
        ..
    } = http;

    // Lower-case the names, and drop the API key before anything else.
    let mut headers = lower_case(headers);
    headers.remove("authorization");

    if path != MCP_PATH {
        return Err(Refusal::new("MCP is served only at /mcp, with no query"));
    }

    if raw_body.is_empty() && !body.is_empty() {
        // The gateway config lacks `packAsBytes`.
        return Err(Refusal::new("the body did not arrive as raw bytes"));
    }
    if raw_body.len() > MAX_BODY_BYTES {
        return Err(Refusal::new("the body is too large"));
    }
    if size >= 0 && usize::try_from(size) != Ok(raw_body.len()) {
        return Err(Refusal::new("the body is not complete"));
    }

    let mut incoming = Incoming {
        agent,
        key: String::new(),
        id: Value::Null,
        params: None,
        part: None,
        session: headers.get("mcp-session-id").cloned(),
        task_id: None,
        extras: vec![],
        held_by_hook: false,
        sets_log_level: false,
        unknown_meta: false,
        unknown_header: false,
    };
    match method.as_str() {
        // A GET opens the stream of messages from the tool server, and a
        // DELETE ends the session. Neither has a body.
        "GET" | "DELETE" => {
            if !raw_body.is_empty() {
                return Err(Refusal::new("a GET or DELETE has a body"));
            }
            let key = if method == "GET" {
                key::STREAM
            } else {
                key::CLOSE_SESSION
            };
            incoming.key = key.to_owned();
        }
        "POST" => read_message(&raw_body, &headers, &mut incoming)?,
        _ => return Err(Refusal::new("MCP does not use this HTTP method")),
    }

    let extra_headers = unknown_headers(&headers);
    incoming.unknown_header = !extra_headers.is_empty();
    incoming.extras.extend(extra_headers);
    Ok(incoming)
}

/// Reads the agent's name from the metadata that the gateway config sets.
/// agentgateway drops a metadata entry whose expression fails, so a missing
/// name means the API key has no `agent` metadata.
fn agent_of(metadata: Option<&Metadata>) -> Option<String> {
    use prost_types::value::Kind;
    let namespace = metadata?.filter_metadata.get(metadata::NAMESPACE)?;
    match namespace.fields.get(metadata::AGENT)?.kind.as_ref()? {
        Kind::StringValue(name) if !name.is_empty() => Some(name.clone()),
        _ => None,
    }
}

fn lower_case(headers: HashMap<String, String>) -> BTreeMap<String, String> {
    let mut lower = BTreeMap::new();
    for (name, value) in headers {
        lower
            .entry(name.to_ascii_lowercase())
            .and_modify(|old: &mut String| {
                old.push_str(", ");
                old.push_str(&value);
            })
            .or_insert(value);
    }
    lower
}

/// The headers that are not on the known list, as extras.
fn unknown_headers(headers: &BTreeMap<String, String>) -> Vec<Extra> {
    headers
        .iter()
        .filter(|(name, _)| !is_known_header(name))
        .map(|(name, value)| Extra {
            place: Place::Header,
            name: name.clone(),
            value: if SECRET_HEADERS.contains(&name.as_str()) {
                HIDDEN.to_owned()
            } else {
                value.clone()
            },
            full_size: None,
        })
        .collect()
}

fn is_known_header(name: &str) -> bool {
    name.starts_with(':') || KNOWN_HEADERS.contains(&name)
}

/// The top-level keys of a JSON-RPC message.
const TOP_LEVEL_KEYS: [&str; 6] = ["jsonrpc", "id", "method", "params", "result", "error"];

/// Reads the body of a POST: one JSON-RPC message of an exact shape.
///
/// - a request: `jsonrpc`, `id`, `method`, and optionally `params`;
/// - a notification: `jsonrpc`, `method`, and optionally `params`;
/// - a reply: `jsonrpc`, `id`, and `result` or `error`. The `id` of an error
///   can be `null`.
fn read_message(
    raw: &[u8],
    headers: &BTreeMap<String, String>,
    incoming: &mut Incoming,
) -> Result<(), Refusal> {
    let text = std::str::from_utf8(raw).map_err(|_| Refusal::new("the body is not UTF-8"))?;
    let Strict(root) = serde_json::from_str(text).map_err(|e| {
        Refusal::new(format!(
            "the body is not one JSON value with no repeated key ({e})"
        ))
    })?;
    let Value::Object(object) = root else {
        return Err(Refusal::new(
            "the body is not one JSON object (batches are not allowed)",
        ));
    };
    // A refusal can carry the `id` of the message, if it has a usable one.
    let id = match object.get("id") {
        Some(id) if is_usable_id(id) => id.clone(),
        _ => Value::Null,
    };
    let refuse = |reason: &str| Refusal {
        id: id.clone(),
        reason: reason.to_owned(),
    };
    if object
        .keys()
        .any(|key| !TOP_LEVEL_KEYS.contains(&key.as_str()))
    {
        return Err(refuse("the message has a key that JSON-RPC does not"));
    }
    if object.get("jsonrpc") != Some(&json!("2.0")) {
        return Err(refuse("the message is not JSON-RPC 2.0"));
    }
    incoming.id = id.clone();

    // The raw JSON text of the part that has the content.
    let content = |name: &str| -> Result<Option<String>, Refusal> {
        let parts: HashMap<String, Box<RawValue>> = serde_json::from_str(text)
            .map_err(|_| refuse("the body cannot be read a second time"))?;
        Ok(parts.get(name).map(|raw| raw.get().to_owned()))
    };

    let meta_holder: Option<&Value>;
    if let Some(method) = object.get("method") {
        let Value::String(method) = method else {
            return Err(refuse("the method is not a string"));
        };
        if !is_method_name(method) {
            return Err(refuse("the method name is not valid"));
        }
        if object.contains_key("result") || object.contains_key("error") {
            return Err(refuse("a message with a method has a result or an error"));
        }
        let is_request = object.contains_key("id");
        if is_request && id.is_null() {
            return Err(refuse("the id is not a string or a 64-bit integer"));
        }
        // The names must fit the shape. A notification named `tools/call`,
        // for example, would not reach the hook that holds `tools/call`.
        if is_request == method.starts_with("notifications/") {
            return Err(refuse(
                "a request has an id and a notification does not, and only a notification is named notifications/...",
            ));
        }
        let params = object.get("params");
        if params.is_some_and(|params| !params.is_object()) {
            return Err(refuse("params is not an object"));
        }
        if is_request {
            incoming.held_by_hook = HOOK_METHODS.contains(&method.as_str());
            if method == "initialize" && headers.contains_key("mcp-session-id") {
                incoming.key = key::REPEAT_INITIALIZE.to_owned();
            }
        }
        if incoming.key.is_empty() {
            incoming.key = method.clone();
        }
        if params.is_some() {
            incoming.params = content("params")?;
        }
        if method == "tasks/update" {
            let task_id = params.and_then(|params| params.get("taskId"));
            incoming.task_id = task_id.and_then(Value::as_str).map(str::to_owned);
        }
        meta_holder = params;
    } else {
        // A reply: the agent answers a question of the tool server.
        if object.contains_key("params") {
            return Err(refuse("a reply has params"));
        }
        let reply = match (object.get("result"), object.get("error")) {
            (Some(result), None) => {
                if id.is_null() {
                    return Err(refuse(
                        "the id of a result is not a string or a 64-bit integer",
                    ));
                }
                ("result", result)
            }
            (None, Some(error)) => {
                // The id of an error can be `null`, but it must be there.
                match object.get("id") {
                    Some(Value::Null) => {}
                    Some(other) if is_usable_id(other) => {}
                    _ => return Err(refuse("the id of an error is not usable")),
                }
                ("error", error)
            }
            _ => {
                return Err(refuse(
                    "a message has no method and not one result or error",
                ));
            }
        };
        if !reply.1.is_object() {
            return Err(refuse("the result or error is not an object"));
        }
        incoming.key = key::REPLY.to_owned();
        incoming.part = Some(reply.0);
        incoming.params = content(reply.0)?;
        meta_holder = (reply.0 == "result").then_some(reply.1);
    }

    scan_meta(meta_holder.and_then(|holder| holder.get("_meta")), incoming);
    Ok(())
}

/// Whether agentgateway can read this as the `id` of a message: a string, or
/// an integer that fits in 64 bits. It reads a request with any other `id` as
/// a notification, and forwards it past the hook.
fn is_usable_id(id: &Value) -> bool {
    match id {
        Value::String(_) => true,
        Value::Number(number) => number.as_i64().is_some(),
        _ => false,
    }
}

/// Whether the text can be the method of a message. The allowed characters
/// exclude `:`, so a method can never be mistaken for a key like `:stream`.
fn is_method_name(method: &str) -> bool {
    !method.is_empty()
        && method.len() <= 128
        && method
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b'-'))
}

/// Looks for `_meta` entries that tool-permit does not know.
fn scan_meta(meta: Option<&Value>, incoming: &mut Incoming) {
    let entries: Vec<(&str, &Value)> = match meta {
        None => return,
        Some(Value::Object(map)) => map.iter().map(|(k, v)| (k.as_str(), v)).collect(),
        // `_meta` should be an object. Show whatever it is.
        Some(other) => vec![("_meta", other)],
    };
    for (name, value) in entries {
        if name == LOG_LEVEL_META {
            incoming.sets_log_level = true;
        } else if KNOWN_META.contains(&name) {
            continue;
        } else {
            incoming.unknown_meta = true;
        }
        incoming.extras.push(Extra {
            place: Place::Meta,
            name: name.to_owned(),
            value: value.to_string(),
            full_size: None,
        });
    }
}

// ---- A JSON reader that refuses repeated keys -------------------------------

/// A JSON value, read so that a repeated object key is an error at any
/// depth. serde_json keeps the last of two equal keys without a word, and
/// another parser can keep the first. A repeated key is how two parsers read
/// two different messages from the same bytes.
///
/// It reads any format of serde: [`crate::gateway_config`] reads YAML with
/// it.
pub(crate) struct Strict(pub(crate) Value);

impl<'de> Deserialize<'de> for Strict {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(StrictVisitor).map(Strict)
    }
}

/// The error of [`Strict`] for a repeated key.
pub(crate) const REPEATED_KEY: &str = "an object has the same key twice";

struct StrictVisitor;

impl<'de> Visitor<'de> for StrictVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_bool<E>(self, value: bool) -> Result<Value, E> {
        Ok(Value::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Value, E> {
        Ok(Value::Number(value.into()))
    }

    fn visit_u64<E>(self, value: u64) -> Result<Value, E> {
        Ok(Value::Number(value.into()))
    }

    fn visit_f64<E: de::Error>(self, value: f64) -> Result<Value, E> {
        Number::from_f64(value)
            .map(Value::Number)
            .ok_or_else(|| E::custom("a number is not finite"))
    }

    fn visit_str<E>(self, value: &str) -> Result<Value, E> {
        Ok(Value::String(value.to_owned()))
    }

    fn visit_string<E>(self, value: String) -> Result<Value, E> {
        Ok(Value::String(value))
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(Strict(item)) = seq.next_element()? {
            items.push(item);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut object = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if object.contains_key(&key) {
                return Err(de::Error::custom(REPEATED_KEY));
            }
            let Strict(value) = map.next_value()?;
            object.insert(key, value);
        }
        Ok(Value::Object(object))
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use prost_types::value::Kind;
    use prost_types::{Struct, Value as ProtoValue};

    use super::*;
    use crate::queue::{Event, RequestId};

    const HOUR: Duration = Duration::from_secs(3600);
    /// How long a test waits for something that must occur soon.
    const SOON: Duration = Duration::from_secs(10);
    const API_KEY: &str = "Bearer key-top-secret-0123";

    /// The headers of an ordinary MCP request, as agentgateway sends them.
    fn headers(extra: &[(&str, &str)]) -> HashMap<String, String> {
        let mut headers: HashMap<String, String> = [
            (":method", "POST"),
            (":path", "/mcp"),
            (":authority", "gateway:3917"),
            (":scheme", "http"),
            ("host", "gateway:3917"),
            ("authorization", API_KEY),
            ("content-type", "application/json"),
            ("accept", "application/json, text/event-stream"),
            ("content-length", "100"),
            ("mcp-session-id", "session-1"),
            ("user-agent", "test"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
        for (name, value) in extra {
            headers.insert((*name).to_owned(), (*value).to_owned());
        }
        headers
    }

    fn metadata(agent: Option<&str>) -> Option<Metadata> {
        let mut filter_metadata = HashMap::new();
        if let Some(agent) = agent {
            let value = ProtoValue {
                kind: Some(Kind::StringValue(agent.to_owned())),
            };
            let fields = [(metadata::AGENT.to_owned(), value)].into();
            filter_metadata.insert(metadata::NAMESPACE.to_owned(), Struct { fields });
        }
        Some(Metadata { filter_metadata })
    }

    /// A check for an HTTP request with this verb, headers and body.
    fn check_with(
        verb: &str,
        headers: HashMap<String, String>,
        body: &[u8],
        agent: Option<&str>,
    ) -> CheckRequest {
        CheckRequest {
            attributes: Some(crate::proto::envoy::service::auth::v3::AttributeContext {
                metadata_context: metadata(agent),
                request: Some(attribute_context::Request {
                    http: Some(attribute_context::HttpRequest {
                        method: verb.to_owned(),
                        path: MCP_PATH.to_owned(),
                        headers,
                        size: i64::try_from(body.len()).unwrap(),
                        raw_body: body.to_vec(),
                        ..Default::default()
                    }),
                    ..Default::default()
                }),
                ..Default::default()
            }),
        }
    }

    fn post(body: &str) -> CheckRequest {
        check_with("POST", headers(&[]), body.as_bytes(), Some("inbox-triage"))
    }

    fn post_with(extra_headers: &[(&str, &str)], body: &str) -> CheckRequest {
        let headers = headers(extra_headers);
        check_with("POST", headers, body.as_bytes(), Some("inbox-triage"))
    }

    fn request(method: &str, params: &str) -> String {
        format!(r#"{{"jsonrpc":"2.0","id":7,"method":"{method}","params":{params}}}"#)
    }

    fn notification(method: &str, params: &str) -> String {
        format!(r#"{{"jsonrpc":"2.0","method":"{method}","params":{params}}}"#)
    }

    fn gate_with(policy: &str) -> Gate {
        Gate::new(
            Queue::new(HOUR),
            Arc::new(Policy::parse(policy).unwrap()),
            Questions::new(),
        )
    }

    /// Runs a check that the gate must answer at once. If the gate holds the
    /// message instead, the test fails after `SOON` rather than hanging.
    async fn run(gate: &Gate, request: CheckRequest) -> CheckResponse {
        tokio::time::timeout(SOON, run_held(gate, request))
            .await
            .expect("the gate held a message that it must answer at once")
    }

    /// Runs a check, however long the gate holds it.
    async fn run_held(gate: &Gate, request: CheckRequest) -> CheckResponse {
        gate.check(Request::new(request))
            .await
            .unwrap()
            .into_inner()
    }

    /// Starts a check in a task. Returns the task and the ID of the request
    /// that the check created.
    async fn hold(
        gate: &Gate,
        request: CheckRequest,
    ) -> (tokio::task::JoinHandle<CheckResponse>, RequestId) {
        let mut events = gate.queue.subscribe();
        let task = tokio::spawn({
            let gate = gate.clone();
            async move { run_held(&gate, request).await }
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
            .expect("the gate answered a message that it must hold");
        (task, id)
    }

    fn is_ok(response: &CheckResponse) -> bool {
        response
            .status
            .as_ref()
            .is_some_and(|status| status.code == 0)
            && response.http_response.is_none()
    }

    /// The HTTP status and the JSON body of a refusal.
    fn refusal(response: &CheckResponse) -> (i32, Value) {
        assert_ne!(response.status.as_ref().unwrap().code, 0, "{response:?}");
        let Some(HttpResponse::DeniedResponse(denied)) = &response.http_response else {
            panic!("expected a denied response, got {response:?}");
        };
        let header = &denied.headers[0].header.as_ref().unwrap();
        assert_eq!(
            (&*header.key, &*header.value),
            ("content-type", "application/json")
        );
        (
            denied.status.as_ref().unwrap().code,
            serde_json::from_str(&denied.body).unwrap(),
        )
    }

    fn assert_refused(response: &CheckResponse, why: &str) {
        let (status, body) = refusal(response);
        assert_eq!(status, 403);
        let message = body["error"]["message"].as_str().unwrap();
        assert!(message.contains(why), "{message}");
        assert!(message.contains("Do not retry this call"), "{message}");
    }

    // ---- What passes at once ------------------------------------------------

    #[tokio::test]
    async fn protocol_chatter_passes_and_records_nothing() {
        let gate = gate_with("");
        let messages = [
            notification("notifications/initialized", "{}"),
            notification("notifications/cancelled", r#"{"requestId":1}"#),
            notification("notifications/roots/list_changed", "{}"),
            request("ping", "{}"),
            request("tools/list", "{}"),
            request("resources/list", "{}"),
            request("resources/templates/list", "{}"),
            request("prompts/list", "{}"),
            request("server/discover", "{}"),
            request("tasks/get", r#"{"taskId":"t-1"}"#),
            // No params at all.
            r#"{"jsonrpc":"2.0","id":8,"method":"tools/list"}"#.to_owned(),
        ];
        for message in messages {
            let response = run(&gate, post(&message)).await;
            assert!(is_ok(&response), "{message}: {response:?}");
        }

        // The first `initialize` of a session has no session header yet.
        let initialize = request("initialize", r#"{"protocolVersion":"2025-11-25"}"#);
        let mut first = headers(&[]);
        first.remove("mcp-session-id");
        let first = check_with("POST", first, initialize.as_bytes(), None);
        assert!(is_ok(&run(&gate, first).await));
        assert!(gate.queue.recent(10).is_empty());
    }

    #[tokio::test]
    async fn a_stream_and_closing_the_session_pass() {
        let gate = gate_with("");
        let get = check_with("GET", headers(&[]), b"", Some("inbox-triage"));
        assert!(is_ok(&run(&gate, get).await));
        let delete = check_with("DELETE", headers(&[]), b"", None);
        assert!(is_ok(&run(&gate, delete).await));
        assert!(gate.queue.recent(10).is_empty());
    }

    #[tokio::test]
    async fn the_hook_methods_pass_to_the_hook() {
        let gate = gate_with("");
        let calls = [
            request("tools/call", r#"{"name":"send","arguments":{"a":1}}"#),
            request("resources/read", r#"{"uri":"mem://a"}"#),
            request("prompts/get", r#"{"name":"p"}"#),
        ];
        for call in calls {
            assert!(is_ok(&run(&gate, post(&call)).await), "{call}");
        }
        // The gate recorded nothing: the hook holds them.
        assert!(gate.queue.recent(10).is_empty());
    }

    // ---- What waits for the owner -------------------------------------------

    #[tokio::test]
    async fn a_task_update_waits_for_approval() {
        let gate = gate_with("");
        let params = r#"{"taskId":"t-1","inputResponses":{"q":{"action":"accept"}}}"#;
        let (task, id) = hold(&gate, post(&request("tasks/update", params))).await;

        let held = gate.queue.get(id).unwrap();
        assert_eq!(held.call.agent.as_deref(), Some("inbox-triage"));
        assert_eq!(
            held.call.action,
            Action::Message {
                method: "tasks/update".into(),
                params: Some(params.into()),
                extras: vec![],
                id: Some("7".into()),
                part: None,
                session: Some("session-1".into()),
                params_size: None,
                id_size: None,
                extras_omitted: 0,
            }
        );
        assert!(!task.is_finished());

        gate.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_ok(&task.await.unwrap()));
    }

    #[tokio::test]
    async fn a_denied_message_gets_the_owners_reason_and_its_id() {
        let gate = gate_with("");
        let (task, id) = hold(&gate, post(&request("completion/complete", "{}"))).await;
        let reason = "no completions".to_owned();
        gate.queue.decide(id, Decision::Deny { reason }).unwrap();

        let response = task.await.unwrap();
        let (status, body) = refusal(&response);
        assert_eq!(status, 403);
        assert_eq!(body["jsonrpc"], "2.0");
        assert_eq!(body["id"], 7, "the id of the request");
        assert_eq!(body["error"]["code"], REFUSED_CODE);
        assert_eq!(
            body["error"]["message"],
            "Denied by the owner: no completions. Do not retry this call. Ask the user how to continue."
        );
    }

    #[tokio::test(start_paused = true)]
    async fn no_decision_denies_the_message() {
        let gate = Gate::new(
            Queue::new(12 * HOUR),
            Arc::new(Policy::built_in()),
            Questions::new(),
        );
        let message = post(&notification("notifications/progress", "{}"));
        let response = run_held(&gate, message).await;
        assert_refused(&response, "Not approved in time");
    }

    #[tokio::test]
    async fn a_dropped_check_abandons_the_request() {
        let gate = gate_with("");
        let (task, id) = hold(
            &gate,
            post(&request("resources/subscribe", r#"{"uri":"a"}"#)),
        )
        .await;
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert_eq!(gate.queue.get(id).unwrap().status, Status::Abandoned);
    }

    #[tokio::test]
    async fn replies_and_custom_notifications_wait() {
        let gate = gate_with("");
        let bodies = [
            (
                r#"{"jsonrpc":"2.0","id":5,"result":{"action":"accept","content":{"ok":true}}}"#,
                ":reply",
                r#"{"action":"accept","content":{"ok":true}}"#,
            ),
            (
                r#"{"jsonrpc":"2.0","id":6,"error":{"code":1,"message":"x"}}"#,
                ":reply",
                r#"{"code":1,"message":"x"}"#,
            ),
            // The id of an error can be null.
            (
                r#"{"jsonrpc":"2.0","id":null,"error":{"code":1,"message":"x"}}"#,
                ":reply",
                r#"{"code":1,"message":"x"}"#,
            ),
            (
                r#"{"jsonrpc":"2.0","method":"notifications/acme/anything","params":{"data":"x"}}"#,
                "notifications/acme/anything",
                r#"{"data":"x"}"#,
            ),
        ];
        for (body, key, params) in bodies {
            let (task, id) = hold(&gate, post(body)).await;
            let action = gate.queue.get(id).unwrap().call.action;
            let Action::Message {
                method,
                params: held,
                ..
            } = action
            else {
                panic!("expected a message, got {action:?}");
            };
            assert_eq!((method.as_str(), held.as_deref()), (key, Some(params)));
            gate.queue.decide(id, Decision::Approve).unwrap();
            assert!(is_ok(&task.await.unwrap()), "{body}");
        }
    }

    #[tokio::test]
    async fn the_raw_params_text_is_kept_exactly() {
        let gate = gate_with("");
        let params = r#"{ "taskId" : "t-1",  "big": 18446744073709551617, "f": 1.50 }"#;
        let (_task, id) = hold(&gate, post(&request("tasks/cancel", params))).await;
        let Action::Message { params: held, .. } = gate.queue.get(id).unwrap().call.action else {
            panic!("expected a message");
        };
        assert_eq!(held.as_deref(), Some(params));
    }

    // ---- The tool server's questions ----------------------------------------

    const QUESTIONS: &str =
        r#"{"q1":{"method":"elicitation/create","params":{"message":"Which account?"}}}"#;

    fn gate_that_saw_a_task_question() -> Gate {
        let gate = gate_with("");
        let result =
            format!(r#"{{"taskId":"t-1","status":"input_required","inputRequests":{QUESTIONS}}}"#);
        let scope = Scope {
            agent: Some("inbox-triage"),
            session: Some("session-1"),
            server: None,
        };
        gate.questions
            .note_result(scope, "tasks/get", result.as_bytes());
        gate
    }

    #[tokio::test]
    async fn an_answer_to_a_task_carries_the_question_of_that_task() {
        let gate = gate_that_saw_a_task_question();
        let answers = r#"{"taskId":"t-1","inputResponses":{"q1":{"action":"accept"}}}"#;
        let (task, id) = hold(&gate, post(&request("tasks/update", answers))).await;
        assert_eq!(
            gate.queue.get(id).unwrap().call.question.as_deref(),
            Some(QUESTIONS)
        );
        // The question changes nothing about the decision.
        gate.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_ok(&task.await.unwrap()));
    }

    #[tokio::test]
    async fn without_a_match_a_message_has_no_question() {
        let gate = gate_that_saw_a_task_question();
        let other_task = request("tasks/update", r#"{"taskId":"t-2"}"#);
        let no_task = request("tasks/update", r#"{"inputResponses":{}}"#);
        let task_is_number = request("tasks/update", r#"{"taskId":1}"#);
        // Only an answer to a task has a question.
        let cancel = request("tasks/cancel", r#"{"taskId":"t-1"}"#);
        for body in [other_task, no_task, task_is_number, cancel] {
            let (_task, id) = hold(&gate, post(&body)).await;
            assert_eq!(gate.queue.get(id).unwrap().call.question, None, "{body}");
        }
        // Another agent.
        let update = request("tasks/update", r#"{"taskId":"t-1"}"#);
        let other_agent = check_with(
            "POST",
            headers(&[]),
            update.as_bytes(),
            Some("research-bot"),
        );
        let (_task, id) = hold(&gate, other_agent).await;
        assert_eq!(gate.queue.get(id).unwrap().call.question, None);
    }

    #[tokio::test]
    async fn a_denied_answer_to_a_task_keeps_the_question_on_record() {
        let gate = gate_that_saw_a_task_question();
        let deny = Policy::parse("[defaults]\n\"tasks/update\" = \"deny\"").unwrap();
        let gate = Gate::new(gate.queue.clone(), Arc::new(deny), gate.questions.clone());
        let update = request("tasks/update", r#"{"taskId":"t-1"}"#);
        run(&gate, post(&update)).await;
        let recorded = gate.queue.recent(1).remove(0);
        assert!(matches!(recorded.status, Status::Denied { .. }));
        assert_eq!(recorded.call.question.as_deref(), Some(QUESTIONS));
    }

    // ---- The gateway config -------------------------------------------------

    #[tokio::test]
    async fn the_gate_refuses_everything_while_the_gateway_config_fails_its_check() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("config.yaml");
        let watch = Watch::with_settle(&path, HOUR, Duration::ZERO);
        let gate = gate_with("").with_gateway_config(Some(watch));
        // A message that the gate allows, and one that it leaves to the hook.
        let ping = request("ping", "{}");
        let call = request("tools/call", r#"{"name":"send_email","arguments":{}}"#);

        // A config without the hook block: the hook would not hold the call.
        let mut config: Value = serde_yaml_ng::from_str(gateway_config::SHIPPED).unwrap();
        let policies = config["mcp"]["policies"].as_object_mut().unwrap();
        policies.remove("mcpGuardrails");
        let without_hook = serde_yaml_ng::to_string(&config).unwrap();

        for broken in [None, Some(without_hook.as_str()), Some("not: a config")] {
            match broken {
                Some(text) => std::fs::write(&path, text).unwrap(),
                None => assert!(!path.exists()),
            }
            for body in [&ping, &call] {
                let response = run(&gate, post(body)).await;
                assert_refused(&response, "fails its check");
                // The answer has the id of the message, and no detail.
                let (_, body) = refusal(&response);
                assert_eq!(body["id"], 7);
                let message = body["error"]["message"].as_str().unwrap();
                assert!(message.contains("The owner sees why"), "{message}");
            }
        }
        // Nothing is recorded: no card, and no history to fill.
        assert!(gate.queue.recent(10).is_empty());

        // The owner repairs the file. No restart is needed.
        std::fs::write(&path, gateway_config::SHIPPED).unwrap();
        assert!(is_ok(&run(&gate, post(&ping)).await));
        assert!(is_ok(&run(&gate, post(&call)).await));

        // And breaks it again.
        std::fs::write(&path, without_hook).unwrap();
        assert_refused(&run(&gate, post(&call)).await, "fails its check");
    }

    #[tokio::test]
    async fn the_gate_refuses_everything_while_the_gateway_loads_a_changed_config() {
        // The file passes, but it is new: the gateway may still run the one
        // before it, which can be the one without the hook.
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("config.yaml");
        std::fs::write(&path, gateway_config::SHIPPED).unwrap();
        let gate = gate_with("").with_gateway_config(Some(Watch::new(&path, HOUR)));
        let call = request("tools/call", r#"{"name":"send_email","arguments":{}}"#);
        for body in [&request("ping", "{}"), &call] {
            let (status, body) = refusal(&run(&gate, post(body)).await);
            assert_eq!(status, 403);
            assert_eq!(body["id"], 7);
            let message = body["error"]["message"].as_str().unwrap();
            // The agent may try again: this is over in seconds.
            assert!(message.contains("Try again in 5 s."), "{message}");
            assert!(!message.contains("Do not retry"), "{message}");
        }
        assert!(gate.queue.recent(10).is_empty());
    }

    #[tokio::test]
    async fn a_gate_that_does_not_watch_the_gateway_config_does_not_check_it() {
        let gate = gate_with("").with_gateway_config(None);
        assert!(is_ok(&run(&gate, post(&request("ping", "{}"))).await));
    }

    // ---- Extras -------------------------------------------------------------

    #[tokio::test]
    async fn a_second_initialize_is_refused_and_recorded() {
        let gate = gate_with("");
        let initialize = request("initialize", r#"{"protocolVersion":"2025-11-25"}"#);
        // `post` sends a session header, so this is the second initialize.
        let response = run(&gate, post(&initialize)).await;
        assert_refused(&response, r#"built-in.":repeat-initialize" = "deny""#);
        let recorded = gate.queue.recent(10);
        assert_eq!(recorded.len(), 1);
        let Action::Message { method, .. } = &recorded[0].call.action else {
            panic!("expected a message");
        };
        assert_eq!(method, ":repeat-initialize");
    }

    #[tokio::test]
    async fn a_second_initialize_waits_if_a_rule_asks() {
        let gate = gate_with("[agents.inbox-triage]\n\":repeat-initialize\" = \"ask\"");
        let initialize = request("initialize", r#"{"protocolVersion":"2025-11-25"}"#);
        let (task, id) = hold(&gate, post(&initialize)).await;
        let Action::Message { method, .. } = gate.queue.get(id).unwrap().call.action else {
            panic!("expected a message");
        };
        assert_eq!(method, ":repeat-initialize");
        gate.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_ok(&task.await.unwrap()));
    }

    #[tokio::test]
    async fn an_unknown_meta_key_waits_and_a_known_one_does_not() {
        let gate = gate_with("");
        let known = request(
            "tools/list",
            r#"{"_meta":{"progressToken":1,"traceparent":"00-a-b-01","io.modelcontextprotocol/clientInfo":{"name":"c"},"claudecode/toolUseId":"t","callId":"c","x-codex-turn-metadata":{"model":"m"}}}"#,
        );
        assert!(is_ok(&run(&gate, post(&known)).await));
        assert!(gate.queue.recent(10).is_empty());

        let unknown = request(
            "tools/list",
            r#"{"_meta":{"progressToken":1,"x-secret":{"a":[1]}}}"#,
        );
        let (task, id) = hold(&gate, post(&unknown)).await;
        let Action::Message { method, extras, .. } = gate.queue.get(id).unwrap().call.action else {
            panic!("expected a message");
        };
        assert_eq!(method, "tools/list");
        let expected = Extra {
            place: Place::Meta,
            name: "x-secret".into(),
            value: r#"{"a":[1]}"#.into(),
            full_size: None,
        };
        assert_eq!(extras, [expected]);
        gate.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_ok(&task.await.unwrap()));
    }

    #[tokio::test]
    async fn an_unknown_meta_key_in_a_notification_or_a_result_waits() {
        let gate = gate_with("");
        let note = notification("notifications/initialized", r#"{"_meta":{"x":1}}"#);
        let (_task, id) = hold(&gate, post(&note)).await;
        assert_eq!(gate.queue.get(id).unwrap().status, Status::Pending);

        let reply = r#"{"jsonrpc":"2.0","id":3,"result":{"_meta":{"y":2}}}"#;
        let (_task, id) = hold(&gate, post(reply)).await;
        let Action::Message { extras, .. } = gate.queue.get(id).unwrap().call.action else {
            panic!("expected a message");
        };
        assert_eq!(extras.len(), 1);
        assert_eq!(extras[0].name, "y");
    }

    #[tokio::test]
    async fn a_meta_that_is_not_an_object_waits() {
        let gate = gate_with("");
        let (_task, id) = hold(&gate, post(&request("tools/list", r#"{"_meta":"text"}"#))).await;
        let Action::Message { extras, .. } = gate.queue.get(id).unwrap().call.action else {
            panic!("expected a message");
        };
        assert_eq!(extras[0].name, "_meta");
        assert_eq!(extras[0].value, r#""text""#);
    }

    #[tokio::test]
    async fn the_log_level_in_meta_counts_as_set_level() {
        let gate = gate_with("");
        let body = request(
            "tools/list",
            r#"{"_meta":{"io.modelcontextprotocol/logLevel":"debug"}}"#,
        );
        let (_task, id) = hold(&gate, post(&body)).await;
        let Action::Message { method, extras, .. } = gate.queue.get(id).unwrap().call.action else {
            panic!("expected a message");
        };
        assert_eq!(method, "tools/list");
        assert_eq!(extras[0].name, "io.modelcontextprotocol/logLevel");

        // If the owner allows `logging/setLevel`, so is the log level.
        let permissive = gate_with("[defaults]\n\"logging/setLevel\" = \"allow\"");
        assert!(is_ok(&run(&permissive, post(&body)).await));
    }

    #[tokio::test]
    async fn a_flood_of_held_messages_stops_at_the_pending_limit() {
        let gate = gate_with("");
        let body = request("tasks/cancel", r#"{"taskId":"t"}"#);
        let mut held = Vec::new();
        while gate.queue.admit(Some("inbox-triage")).is_ok() {
            held.push(hold(&gate, post_with(&[], &body)).await);
        }
        let waiting = gate.queue.pending().len();

        assert!(!is_ok(&run(&gate, post_with(&[], &body)).await));
        assert_eq!(gate.queue.pending().len(), waiting);
    }

    #[tokio::test(start_paused = true)]
    async fn a_flood_of_refused_messages_is_refused_but_not_all_recorded() {
        let gate = gate_with("");
        let body = request("no/such-method", "{}");
        for _ in 0..200 {
            assert!(!is_ok(&run(&gate, post_with(&[], &body)).await));
        }
        assert_eq!(gate.queue.recent(1000).len(), 120);
    }

    /// The size of the text that the history keeps of a request.
    fn recorded_bytes(request: &crate::queue::Request) -> usize {
        let call = &request.call;
        let texts = [&call.agent, &call.server, &call.question, &request.rule];
        serde_json::to_string(&call.action).unwrap().len()
            + texts
                .iter()
                .filter_map(|t| t.as_ref())
                .map(String::len)
                .sum::<usize>()
    }

    #[tokio::test]
    async fn refused_messages_are_recorded_short_whatever_makes_them_big() {
        // Just under the biggest body, with room for the rest of the message.
        let long = "a".repeat(MAX_BODY_BYTES - 200);
        let many_keys: Vec<_> = (0..150_000).map(|n| format!(r#""k{n}":1"#)).collect();
        let many_keys = format!(r#"{{"_meta":{{{}}}}}"#, many_keys.join(","));
        let bodies = [
            (
                "params",
                request("no/such-method", &format!(r#"{{"data":"{long}"}}"#)),
            ),
            (
                "a string id",
                format!(r#"{{"jsonrpc":"2.0","id":"{long}","method":"no/such-method"}}"#),
            ),
            (
                "the value of an unknown _meta key",
                request(
                    "no/such-method",
                    &format!(r#"{{"_meta":{{"x":"{long}"}}}}"#),
                ),
            ),
            (
                "the name of an unknown _meta key",
                request("no/such-method", &format!(r#"{{"_meta":{{"{long}":1}}}}"#)),
            ),
            (
                "many unknown _meta keys",
                request("no/such-method", &many_keys),
            ),
            (
                "the result of a reply",
                format!(r#"{{"jsonrpc":"2.0","id":5,"result":{{"data":"{long}"}}}}"#),
            ),
            (
                "the error of a reply",
                format!(r#"{{"jsonrpc":"2.0","id":5,"error":{{"data":"{long}"}}}}"#),
            ),
        ];
        // A header of this size would not pass the gateway, but the gate does
        // not count on that.
        let header = "h".repeat(100_000);
        let headers: [(&str, &str); 2] = [("x-extra", &header), ("mcp-session-id", &header)];
        for (what, body) in bodies {
            assert!(body.len() <= MAX_BODY_BYTES, "{what}: {}", body.len());
            let gate = gate_with("[defaults]\n\":reply\" = \"deny\"\n\":unknown-meta\" = \"deny\"");
            let count = 10;
            for _ in 0..count {
                let response = run(&gate, post_with(&headers, &body)).await;
                assert_refused(&response, "= \"deny\"");
            }
            let recorded = gate.queue.recent(1000);
            assert_eq!(recorded.len(), count, "{what}");
            let total: usize = recorded.iter().map(recorded_bytes).sum();
            assert!(total < count * 16 * 1024, "{what}: {total} bytes");
        }
    }

    #[tokio::test]
    async fn a_big_message_that_waits_or_that_a_rule_allows_is_recorded_whole() {
        let long = "a".repeat(100_000);
        let params = format!(r#"{{"data":"{long}","_meta":{{"x-key":"{long}"}}}}"#);
        let body = format!(
            r#"{{"jsonrpc":"2.0","id":"{long}","method":"tasks/update","params":{params}}}"#
        );
        let headers: [(&str, &str); 2] = [("x-extra", &long), ("mcp-session-id", &long)];
        let extra = |place, name: &str, value: String| Extra {
            place,
            name: name.into(),
            value,
            full_size: None,
        };
        let whole = Action::Message {
            method: "tasks/update".into(),
            params: Some(params.clone()),
            extras: vec![
                extra(Place::Meta, "x-key", format!(r#""{long}""#)),
                extra(Place::Header, "x-extra", long.clone()),
            ],
            id: Some(format!(r#""{long}""#)),
            part: None,
            session: Some(long.clone()),
            params_size: None,
            id_size: None,
            extras_omitted: 0,
        };

        let asks = gate_with("");
        let (_task, id) = hold(&asks, post_with(&headers, &body)).await;
        assert!(asks.queue.get(id).unwrap().call.action == whole);

        let allows = gate_with(
            "[defaults]\n\"tasks/update\" = \"allow\"\n\":unknown-meta\" = \"allow\"\n\":unknown-header\" = \"allow\"",
        );
        assert!(is_ok(&run(&allows, post_with(&headers, &body)).await));
        let recorded = allows.queue.recent(10).remove(0);
        assert_eq!(recorded.status, Status::Approved);
        assert!(recorded.call.action == whole);
    }

    #[tokio::test]
    async fn only_ids_that_the_gateway_can_read_are_accepted() {
        let gate = gate_with("");
        for id in [
            "1.5",
            "1.0",
            "1e3",
            "9223372036854775808",
            "-9223372036854775809",
            "null",
            "true",
            "[1]",
        ] {
            let body = format!(
                r#"{{"jsonrpc":"2.0","id":{id},"method":"tools/call","params":{{"name":"t"}}}}"#
            );
            assert!(!is_ok(&run(&gate, post(&body)).await), "{id}");
            let reply = format!(r#"{{"jsonrpc":"2.0","id":{id},"result":{{}}}}"#);
            assert!(!is_ok(&run(&gate, post(&reply)).await), "{id}");
        }
        for id in ["1", "-1", "9223372036854775807", r#""a""#] {
            let body = format!(
                r#"{{"jsonrpc":"2.0","id":{id},"method":"tools/call","params":{{"name":"t"}}}}"#
            );
            assert!(is_ok(&run(&gate, post(&body)).await), "{id}");
        }
    }

    #[tokio::test]
    async fn a_reply_keeps_its_id_its_kind_and_its_session() {
        let gate = gate_with("");
        let body = r#"{"jsonrpc":"2.0","id":5,"error":{"code":1,"message":"no"}}"#;
        let (_task, request) = hold(&gate, post_with(&[("mcp-session-id", "s-1")], body)).await;

        let Action::Message {
            method,
            id,
            part,
            session,
            ..
        } = gate.queue.get(request).unwrap().call.action
        else {
            panic!("expected a message");
        };
        assert_eq!(method, ":reply");
        assert_eq!(id.as_deref(), Some("5"));
        assert_eq!(part.as_deref(), Some("error"));
        assert_eq!(session.as_deref(), Some("s-1"));
    }

    #[tokio::test]
    async fn only_the_mcp_path_is_served() {
        let gate = gate_with("");
        let body = request("tools/list", "{}");
        for path in [
            "/sse",
            "/sse?sessionId=abc",
            "/mcp?sessionId=abc",
            "/mcp/",
            "/",
            "",
        ] {
            let mut check = post(&body);
            let http = check.attributes.as_mut().unwrap().request.as_mut().unwrap();
            http.http.as_mut().unwrap().path = path.to_owned();
            assert!(!is_ok(&run(&gate, check).await), "{path}");
        }
        assert!(is_ok(&run(&gate, post(&body)).await));
    }

    #[tokio::test]
    async fn an_unknown_header_waits_and_a_known_one_does_not() {
        let gate = gate_with("");
        let known = [
            ("x-forwarded-for", "10.0.0.1"),
            ("x-forwarded-proto", "https"),
            ("x-request-id", "abc"),
            ("traceparent", "00-a-b-01"),
            ("mcp-protocol-version", "2025-11-25"),
            ("mcp-method", "tools/list"),
            ("x-forwarded-host", "gateway.example"),
            ("sec-fetch-mode", "cors"),
            ("tailscale-user-login", "a@b"),
            ("tailscale-user-name", "A B"),
            ("tailscale-user-profile-pic", "https://example.com/a.png"),
            (
                "tailscale-headers-info",
                "https://tailscale.com/s/serve-headers",
            ),
            ("Accept-Language", "en"),
        ];
        let body = request("tools/list", "{}");
        assert!(is_ok(&run(&gate, post_with(&known, &body)).await));
        assert!(gate.queue.recent(10).is_empty());

        let (task, id) = hold(&gate, post_with(&[("x-hidden", "data")], &body)).await;
        let Action::Message { method, extras, .. } = gate.queue.get(id).unwrap().call.action else {
            panic!("expected a message");
        };
        assert_eq!(method, "tools/list");
        let expected = Extra {
            place: Place::Header,
            name: "x-hidden".into(),
            value: "data".into(),
            full_size: None,
        };
        assert_eq!(extras, [expected]);
        gate.queue.decide(id, Decision::Approve).unwrap();
        assert!(is_ok(&task.await.unwrap()));
    }

    #[tokio::test]
    async fn a_header_that_names_an_identity_is_an_extra() {
        // A tool server behind a proxy can trust headers like these, so the
        // owner must see them. Only the exact names that a proxy adds are
        // known.
        let body = request("tools/list", "{}");
        let headers = [
            ("x-forwarded-user", "admin"),
            ("x-forwarded-email", "admin@example.com"),
            ("x-forwarded-", "empty name"),
            ("tailscale-foo", "1"),
            ("tailscale-user-login-2", "someone"),
            ("tailscale-", "empty name"),
            ("x-forwarded-for-user", "admin"),
            ("sec-fetch-foo", "1"),
        ];
        for (name, value) in headers {
            let gate = gate_with("");
            let (_task, id) = hold(&gate, post_with(&[(name, value)], &body)).await;
            let Action::Message { extras, .. } = gate.queue.get(id).unwrap().call.action else {
                panic!("expected a message");
            };
            let expected = Extra {
                place: Place::Header,
                name: name.into(),
                value: value.into(),
                full_size: None,
            };
            assert_eq!(extras, [expected], "{name}");
        }
    }

    #[tokio::test]
    async fn a_cookie_is_an_unknown_header_and_its_value_is_not_stored() {
        let gate = gate_with("");
        let extra = [
            ("cookie", "session=SECRET-COOKIE"),
            ("Proxy-Authorization", "Basic SECRET"),
        ];
        let (_task, id) = hold(&gate, post_with(&extra, &request("ping", "{}"))).await;
        let held = format!("{:?}", gate.queue.get(id).unwrap());
        assert!(!held.contains("SECRET"), "{held}");
        let Action::Message { extras, .. } = gate.queue.get(id).unwrap().call.action else {
            panic!("expected a message");
        };
        let names: Vec<_> = extras.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["cookie", "proxy-authorization"]);
        assert!(extras.iter().all(|e| e.value == HIDDEN));
    }

    #[tokio::test]
    async fn an_unknown_header_on_a_get_or_a_hook_call_waits_for_the_extra() {
        let gate = gate_with("");
        let get = check_with("GET", headers(&[("x-extra", "1")]), b"", None);
        let (_task, id) = hold(&gate, get).await;
        let Action::Message { method, .. } = gate.queue.get(id).unwrap().call.action else {
            panic!("expected a message");
        };
        assert_eq!(method, ":stream");

        // For a tool call, the hook holds the call. The gate holds the extra.
        let call = request("tools/call", r#"{"name":"send","arguments":{}}"#);
        let (_task, id) = hold(&gate, post_with(&[("x-extra", "1")], &call)).await;
        let Action::Message { method, extras, .. } = gate.queue.get(id).unwrap().call.action else {
            panic!("expected a message");
        };
        assert_eq!(method, "tools/call");
        assert_eq!(extras[0].name, "x-extra");
    }

    // ---- The API key --------------------------------------------------------

    #[tokio::test]
    async fn the_api_key_is_never_stored() {
        let gate = gate_with("");
        // The request has an unknown header and an unknown `_meta` key, so it
        // is held with its extras. The key must not be in them, or anywhere.
        let body = request("tasks/update", r#"{"taskId":"t","_meta":{"x":1}}"#);
        let (_task, id) = hold(&gate, post_with(&[("x-extra", "1")], &body)).await;
        let stored = format!("{:?}", gate.queue.get(id).unwrap());
        assert!(!stored.contains("key-top-secret"), "{stored}");
        assert!(!stored.contains("Bearer"), "{stored}");
        assert!(!stored.to_lowercase().contains("authorization"), "{stored}");

        // Also when the gateway spells the name in capitals.
        let mut loud = headers(&[]);
        loud.remove("authorization");
        loud.insert("Authorization".into(), API_KEY.into());
        loud.insert("X-Other".into(), "1".into());
        let loud = check_with("POST", loud, request("ping", "{}").as_bytes(), None);
        let (_task, id) = hold(&gate, loud).await;
        let stored = format!("{:?}", gate.queue.get(id).unwrap());
        assert!(!stored.contains("key-top-secret"), "{stored}");

        // And a refusal does not repeat it either.
        let bad = check_with("PUT", headers(&[]), b"", None);
        let response = run(&gate, bad).await;
        assert!(!format!("{response:?}").contains("key-top-secret"));
    }

    #[test]
    fn the_api_key_is_dropped_before_the_headers_are_checked() {
        // `authorization` is not a known header, so if the gate kept it, it
        // would be an extra, with its value.
        assert!(!is_known_header("authorization"));
        let body = request("ping", "{}");
        let mut upper = headers(&[]);
        let key = upper.remove("authorization").unwrap();
        assert_eq!(key, API_KEY);
        upper.insert("Authorization".into(), key);
        for headers in [headers(&[]), upper] {
            let check = check_with("POST", headers, body.as_bytes(), Some("inbox-triage"));
            let incoming = read(check).unwrap();
            assert!(!incoming.unknown_header);
            assert!(incoming.extras.is_empty());
        }
    }

    // ---- The policy ---------------------------------------------------------

    #[tokio::test]
    async fn a_rule_can_deny_a_message_for_one_agent() {
        let gate = gate_with("[agents.inbox-triage]\n\"tools/list\" = \"deny\"");
        let response = run(&gate, post(&request("tools/list", "{}"))).await;
        assert_refused(&response, r#"agents.inbox-triage."tools/list" = "deny""#);
        // The denial is recorded as a finished request, and nobody waits.
        let recorded = gate.queue.recent(10);
        assert_eq!(recorded.len(), 1);
        // The rule is in its own field. The owner gave no reason.
        assert_eq!(
            recorded[0].status,
            Status::Denied {
                reason: String::new()
            }
        );
        assert_eq!(
            recorded[0].rule.as_deref(),
            Some(r#"agents.inbox-triage."tools/list" = "deny""#)
        );
        assert!(matches!(recorded[0].call.action, Action::Message { .. }));
        assert_eq!(recorded[0].call.agent.as_deref(), Some("inbox-triage"));

        // Another agent, and a message with no agent name, are not affected.
        let other = check_with(
            "POST",
            headers(&[]),
            request("tools/list", "{}").as_bytes(),
            Some("research-bot"),
        );
        assert!(is_ok(&run(&gate, other).await));
        let nameless = check_with(
            "POST",
            headers(&[]),
            request("tools/list", "{}").as_bytes(),
            None,
        );
        assert!(is_ok(&run(&gate, nameless).await));
    }

    #[tokio::test]
    async fn a_rule_can_allow_a_row_that_asks_by_default() {
        let gate = gate_with(
            "[defaults]\n\"tasks/*\" = \"allow\"\n[agents.inbox-triage]\n\":reply\" = \"allow\"",
        );
        let update = request("tasks/update", r#"{"taskId":"t"}"#);
        assert!(is_ok(&run(&gate, post(&update)).await));
        let reply = r#"{"jsonrpc":"2.0","id":5,"result":{}}"#;
        assert!(is_ok(&run(&gate, post(reply)).await));

        // Both are in the history, approved by their rules, newest first.
        let recorded = gate.queue.recent(10);
        let rules: Vec<_> = recorded.iter().map(|r| r.rule.as_deref()).collect();
        assert_eq!(
            rules,
            [
                Some(r#"agents.inbox-triage.":reply" = "allow""#),
                Some(r#"defaults."tasks/*" = "allow""#),
            ]
        );
        assert!(recorded.iter().all(|r| r.status == Status::Approved));
        let Action::Message { method, params, .. } = &recorded[1].call.action else {
            panic!("expected a message, got {:?}", recorded[1].call.action);
        };
        assert_eq!(method, "tasks/update");
        assert_eq!(params.as_deref(), Some(r#"{"taskId":"t"}"#));

        // For another agent, the reply still waits.
        let other = check_with("POST", headers(&[]), reply.as_bytes(), Some("research-bot"));
        let (_task, id) = hold(&gate, other).await;
        assert_eq!(gate.queue.get(id).unwrap().status, Status::Pending);
    }

    #[tokio::test]
    async fn built_in_chatter_is_not_recorded_but_a_rule_that_allows_is() {
        let gate = gate_with("[defaults]\n\":unknown-header\" = \"allow\"");
        // A built-in rule allows `ping`, and it leaves no trace.
        assert!(is_ok(&run(&gate, post(&request("ping", "{}"))).await));
        assert!(gate.queue.recent(10).is_empty());
        // The owner's rule allows the unknown header, so the message is
        // recorded, with the header and the rule.
        let message = post_with(&[("x-extra", "1")], &request("ping", "{}"));
        assert!(is_ok(&run(&gate, message).await));
        let recorded = gate.queue.recent(10);
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].status, Status::Approved);
        let rule = r#"defaults.":unknown-header" = "allow""#;
        assert_eq!(recorded[0].rule.as_deref(), Some(rule));
        let Action::Message { extras, .. } = &recorded[0].call.action else {
            panic!("expected a message, got {:?}", recorded[0].call.action);
        };
        assert_eq!(extras[0].name, "x-extra");
    }

    #[tokio::test(start_paused = true)]
    async fn a_message_that_a_rule_allows_is_refused_when_it_cannot_be_recorded() {
        let gate = gate_with("[defaults]\n\"tasks/update\" = \"allow\"");
        let update = request("tasks/update", r#"{"taskId":"t"}"#);
        let passed = {
            let mut passed = 0;
            for _ in 0..200 {
                if is_ok(&run(&gate, post(&update)).await) {
                    passed += 1;
                }
            }
            passed
        };
        // The clock is paused, so the budget does not refill: exactly the
        // budget passes, and each one that passed is in the history.
        assert_eq!(passed, 120);
        assert_eq!(gate.queue.recent(1000).len(), 120);
    }

    #[tokio::test]
    async fn the_strictest_outcome_wins() {
        // The method is allowed, but the unknown header is denied.
        let gate = gate_with("[defaults]\n\":unknown-header\" = \"deny\"");
        let response = run(
            &gate,
            post_with(&[("x-extra", "1")], &request("ping", "{}")),
        )
        .await;
        assert_refused(&response, r#"defaults.":unknown-header" = "deny""#);

        // The method asks, and the extra is allowed: it still asks.
        let gate = gate_with("[defaults]\n\":unknown-header\" = \"allow\"");
        let update = request("tasks/update", r#"{"taskId":"t"}"#);
        let (_task, id) = hold(&gate, post_with(&[("x-extra", "1")], &update)).await;
        assert_eq!(gate.queue.get(id).unwrap().status, Status::Pending);

        // The method is allowed, and the extra is allowed: it passes.
        let ping = request("ping", "{}");
        assert!(is_ok(
            &run(&gate, post_with(&[("x-extra", "1")], &ping)).await
        ));
    }

    #[tokio::test]
    async fn an_unknown_request_method_is_denied_by_default() {
        let gate = gate_with("");
        let response = run(&gate, post(&request("foo/bar", "{}"))).await;
        assert_refused(&response, r#"built-in."*" = "deny""#);
        assert_eq!(gate.queue.recent(10).len(), 1);
    }

    // ---- What the gate cannot read ------------------------------------------

    #[tokio::test]
    async fn a_message_that_cannot_be_read_is_refused_and_not_recorded() {
        let gate = gate_with("");
        let long_method = "a".repeat(129);
        let cases: Vec<(&str, Vec<u8>)> = vec![
            ("not UTF-8", b"{\"jsonrpc\":\"2.0\",\"method\":\"\xff\"}".to_vec()),
            ("an empty body", b"".to_vec()),
            ("not JSON", b"not json".to_vec()),
            ("a BOM", b"\xef\xbb\xbf{}".to_vec()),
            ("a batch", format!("[{}]", request("ping", "{}")).into_bytes()),
            ("a string", br#""ping""#.to_vec()),
            ("null", b"null".to_vec()),
            ("two objects", format!("{}{}", request("ping", "{}"), request("ping", "{}")).into_bytes()),
            ("trailing text", format!("{} x", request("ping", "{}")).into_bytes()),
            (
                "a repeated top-level key",
                br#"{"jsonrpc":"2.0","id":1,"method":"ping","method":"tasks/update","params":{}}"#.to_vec(),
            ),
            (
                "a repeated key in params",
                br#"{"jsonrpc":"2.0","id":1,"method":"tasks/update","params":{"taskId":"a","taskId":"b"}}"#.to_vec(),
            ),
            (
                "a repeated key in arguments",
                br#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"x","arguments":{"to":"a","to":"b"}}}"#.to_vec(),
            ),
            (
                "a repeated key that is escaped",
                br#"{"jsonrpc":"2.0","id":1,"method":"ping","method":"tasks/update"}"#.to_vec(),
            ),
            (
                "a repeated key in an array of objects",
                br#"{"jsonrpc":"2.0","id":1,"method":"tasks/update","params":{"a":[{"k":1,"k":2}]}}"#.to_vec(),
            ),
            (
                "an extra top-level key",
                br#"{"jsonrpc":"2.0","id":1,"method":"ping","extra":1}"#.to_vec(),
            ),
            (
                "a top-level key in other case",
                br#"{"jsonrpc":"2.0","id":1,"Method":"ping"}"#.to_vec(),
            ),
            ("no jsonrpc", br#"{"id":1,"method":"ping"}"#.to_vec()),
            (
                "another jsonrpc version",
                br#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#.to_vec(),
            ),
            (
                "a method that is not a string",
                br#"{"jsonrpc":"2.0","id":1,"method":5}"#.to_vec(),
            ),
            (
                "a method that looks like a gate key",
                br#"{"jsonrpc":"2.0","id":1,"method":":stream"}"#.to_vec(),
            ),
            (
                "a notification that looks like a gate key",
                br#"{"jsonrpc":"2.0","method":":stream"}"#.to_vec(),
            ),
            ("an empty method", br#"{"jsonrpc":"2.0","id":1,"method":""}"#.to_vec()),
            (
                "a method with a space",
                br#"{"jsonrpc":"2.0","id":1,"method":"tools/call "}"#.to_vec(),
            ),
            (
                "a method that is too long",
                format!(r#"{{"jsonrpc":"2.0","id":1,"method":"{long_method}"}}"#).into_bytes(),
            ),
            (
                "a notification named like a hook method",
                notification("tools/call", r#"{"name":"send","arguments":{}}"#).into_bytes(),
            ),
            (
                "a notification named like a request",
                notification("tasks/update", "{}").into_bytes(),
            ),
            (
                "a request named like a notification",
                request("notifications/initialized", "{}").into_bytes(),
            ),
            (
                "a request with a null id",
                br#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#.to_vec(),
            ),
            (
                "a request with an id that is a list",
                br#"{"jsonrpc":"2.0","id":[1],"method":"ping"}"#.to_vec(),
            ),
            (
                "params that is a list",
                br#"{"jsonrpc":"2.0","id":1,"method":"ping","params":[]}"#.to_vec(),
            ),
            (
                "params that is null",
                br#"{"jsonrpc":"2.0","id":1,"method":"ping","params":null}"#.to_vec(),
            ),
            (
                "a method and a result",
                br#"{"jsonrpc":"2.0","id":1,"method":"ping","result":{}}"#.to_vec(),
            ),
            (
                "a result and an error",
                br#"{"jsonrpc":"2.0","id":1,"result":{},"error":{}}"#.to_vec(),
            ),
            ("a reply with no id", br#"{"jsonrpc":"2.0","result":{}}"#.to_vec()),
            (
                "a result with a null id",
                br#"{"jsonrpc":"2.0","id":null,"result":{}}"#.to_vec(),
            ),
            (
                "a reply with params",
                br#"{"jsonrpc":"2.0","id":1,"result":{},"params":{}}"#.to_vec(),
            ),
            (
                "a result that is not an object",
                br#"{"jsonrpc":"2.0","id":1,"result":5}"#.to_vec(),
            ),
            ("only jsonrpc", br#"{"jsonrpc":"2.0"}"#.to_vec()),
            ("an empty object", b"{}".to_vec()),
            ("a number that is out of range", br#"{"jsonrpc":"2.0","id":1e999,"method":"ping"}"#.to_vec()),
            (
                "nesting that is too deep",
                format!(
                    r#"{{"jsonrpc":"2.0","id":1,"method":"tasks/update","params":{{"a":{}1{}}}}}"#,
                    "[".repeat(200),
                    "]".repeat(200)
                )
                .into_bytes(),
            ),
        ];
        for (what, body) in cases {
            let response = run(&gate, check_with("POST", headers(&[]), &body, None)).await;
            let (status, _) = refusal(&response);
            assert_eq!(status, 403, "{what}");
        }
        assert!(
            gate.queue.recent(10).is_empty(),
            "a message that cannot be read must not create a request"
        );
    }

    #[tokio::test]
    async fn a_refusal_carries_the_id_when_there_is_one() {
        let gate = gate_with("");
        let body = br#"{"jsonrpc":"2.0","id":"abc","method":"ping","extra":1}"#;
        let response = run(&gate, check_with("POST", headers(&[]), body, None)).await;
        let (_, error) = refusal(&response);
        assert_eq!(error["id"], "abc");

        let response = run(&gate, check_with("POST", headers(&[]), b"[]", None)).await;
        let (_, error) = refusal(&response);
        assert_eq!(error["id"], Value::Null);
    }

    #[tokio::test]
    async fn other_http_requests_are_refused() {
        let gate = gate_with("");
        for verb in ["PUT", "PATCH", "OPTIONS", "HEAD", "get", ""] {
            let response = run(&gate, check_with(verb, headers(&[]), b"", None)).await;
            assert_refused(&response, "cannot read it");
        }
        // A GET or DELETE with a body.
        for verb in ["GET", "DELETE"] {
            let body = request("ping", "{}");
            let response = run(&gate, check_with(verb, headers(&[]), body.as_bytes(), None)).await;
            assert_refused(&response, "cannot read it");
        }
        assert!(gate.queue.recent(10).is_empty());
    }

    #[tokio::test]
    async fn a_check_without_what_the_gate_needs_is_refused() {
        let gate = gate_with("");
        let nothing = CheckRequest { attributes: None };
        assert_refused(&run(&gate, nothing).await, "no attributes");

        let mut no_http = post(&request("ping", "{}"));
        no_http.attributes.as_mut().unwrap().request = None;
        assert_refused(&run(&gate, no_http).await, "no HTTP request");

        // A gateway that does not send the body as raw bytes.
        let mut text_body = post(&request("ping", "{}"));
        let http = text_body
            .attributes
            .as_mut()
            .unwrap()
            .request
            .as_mut()
            .unwrap()
            .http
            .as_mut()
            .unwrap();
        http.body = String::from_utf8(std::mem::take(&mut http.raw_body)).unwrap();
        assert_refused(&run(&gate, text_body).await, "raw bytes");
    }

    #[tokio::test]
    async fn a_body_that_is_too_large_or_partial_is_refused() {
        let gate = gate_with("");
        let big = " ".repeat(MAX_BODY_BYTES + 1);
        let body = format!("{}{big}", request("ping", "{}"));
        let response = run(
            &gate,
            check_with("POST", headers(&[]), body.as_bytes(), None),
        )
        .await;
        assert_refused(&response, "too large");

        // The gateway reports the size of the whole body. A shorter body is a
        // partial one.
        let mut partial = post(&request("ping", "{}"));
        let http = partial
            .attributes
            .as_mut()
            .unwrap()
            .request
            .as_mut()
            .unwrap()
            .http
            .as_mut()
            .unwrap();
        http.size += 10;
        assert_refused(&run(&gate, partial).await, "not complete");
    }

    #[tokio::test]
    async fn a_body_at_the_limit_is_read() {
        let gate = gate_with("");
        let padding = " ".repeat(MAX_BODY_BYTES - request("ping", "{}").len());
        let body = format!("{}{padding}", request("ping", "{}"));
        assert_eq!(body.len(), MAX_BODY_BYTES);
        let response = run(
            &gate,
            check_with("POST", headers(&[]), body.as_bytes(), None),
        )
        .await;
        assert!(is_ok(&response), "{response:?}");
    }

    #[test]
    fn the_agent_name_comes_from_the_metadata() {
        let name = |agent| agent_of(metadata(agent).as_ref());
        assert_eq!(name(Some("inbox-triage")).as_deref(), Some("inbox-triage"));
        assert_eq!(name(Some("")), None);
        assert_eq!(name(None), None);
        assert_eq!(agent_of(None), None);
    }

    #[test]
    fn a_repeated_key_is_found_at_any_depth() {
        let read = |text: &str| serde_json::from_str::<Strict>(text).is_ok();
        assert!(read(r#"{"a":{"b":[1,{"c":null}]},"d":"e"}"#));
        assert!(read("[1, 2.5, -3, true, null, \"x\", {}]"));
        assert!(!read(r#"{"a":1,"a":2}"#));
        assert!(!read(r#"{"a":{"b":1,"b":1}}"#));
        assert!(!read(r#"[{"a":1,"a":1}]"#));
        assert!(!read(r#"{"a":1,"a":2}"#));
    }
}
