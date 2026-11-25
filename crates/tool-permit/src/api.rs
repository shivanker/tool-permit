//! The HTTP API of the approval app. The owner lists requests, approves or
//! denies them, and follows changes with server-sent events. The same server
//! serves the web app (see [`crate::web`]).
//!
//! The queue has the live requests, and the store has the history.
//!
//! Every route except `/api/health` and `/api/login` needs the owner: either
//! the session cookie from `/api/login`, or `Authorization: Bearer <token>`.

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use axum::extract::{Path, Query, State};
use axum::http::header::{AUTHORIZATION, COOKIE, SET_COOKIE};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{self, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::wrappers::errors::BroadcastStreamRecvError;
use tokio_stream::{Stream, StreamExt};
use tracing::{error, info, warn};

use crate::auth::{CODE_LIFETIME, OwnerToken, SESSION_COOKIE, SignInCodes, find_cookie};
use crate::gateway_config::Watch;
use crate::push::{self, Message, Push};
use crate::queue::{Action, DecideError, Decision, Event, Extra, Queue, Request, RequestId};
use crate::store::{Store, Subscription};
use crate::web;

/// How long a session cookie lasts.
const SESSION_MAX_AGE: Duration = Duration::from_secs(365 * 24 * 3600);
/// How many sign-in codes tool-permit checks at the same time. A wrong guess
/// keeps its place for a second, so this also caps wrong guesses at about
/// this many a second, from everyone together. The owner token does not need
/// a place.
pub const SIGN_IN_SLOTS: usize = 4;
/// The default number of requests in a list.
const DEFAULT_LIMIT: usize = 100;
const MAX_LIMIT: usize = 1000;

#[derive(Clone)]
struct App {
    queue: Queue,
    store: Store,
    push: Push,
    owner: Arc<OwnerToken>,
    codes: Arc<SignInCodes>,
    sign_in_slots: Arc<tokio::sync::Semaphore>,
    gateway_config: Option<Watch>,
}

/// The routes of the API and the web app. With `gateway_config`, the app can
/// show what is wrong with that file.
pub fn router(
    queue: Queue,
    store: Store,
    push: Push,
    owner: OwnerToken,
    gateway_config: Option<Watch>,
) -> Router {
    let app = App {
        queue,
        store,
        push,
        gateway_config,
        owner: Arc::new(owner),
        codes: Arc::new(SignInCodes::new(CODE_LIFETIME)),
        sign_in_slots: Arc::new(tokio::sync::Semaphore::new(SIGN_IN_SLOTS)),
    };
    let owner_only = Router::new()
        .route("/api/session", get(session))
        .route("/api/sign-in-codes", post(create_sign_in_code))
        .route("/api/requests", get(list_requests))
        .route("/api/requests/{id}", get(get_request))
        .route("/api/requests/{id}/approve", post(approve))
        .route("/api/requests/{id}/deny", post(deny))
        .route("/api/events", get(events))
        .route("/api/push", get(push_status))
        .route(
            "/api/push/subscriptions",
            post(subscribe).delete(unsubscribe),
        )
        .route("/api/push/test", post(push_test))
        .route("/api/gateway-config", get(gateway_config_status))
        .route_layer(middleware::from_fn_with_state(app.clone(), require_owner));
    Router::new()
        .route("/api/health", get(|| async { "ok" }))
        .route("/api/login", post(login))
        .route("/api/logout", post(logout))
        .merge(owner_only)
        .fallback(web::serve_app)
        .layer(middleware::map_response(security_headers))
        .with_state(app)
}

/// Serves the API and the web app on `listener`.
pub async fn serve(listener: TcpListener, router: Router) -> std::io::Result<()> {
    axum::serve(listener, router).await
}

// ---- Sign-in -----------------------------------------------------------

#[derive(Deserialize)]
struct Login {
    /// The owner token, or a one-time sign-in code.
    token: String,
}

async fn login(State(app): State<App>, Json(login): Json<Login>) -> Response {
    // The owner token is checked first, with no limit: it is long and random,
    // so it needs none, and wrong guesses must not lock the owner out.
    let how = if app.owner.matches_token(&login.token) {
        "the owner token"
    } else {
        // A sign-in code is short. A slot first, before the check: a guess
        // that has to wait for its answer cannot run in parallel with many
        // others.
        let Ok(_slot) = app.sign_in_slots.clone().try_acquire_owned() else {
            warn!("a sign-in was refused: too many at the same time");
            let message = "Too many sign-ins at the same time. Try again in a few seconds.";
            return ApiError::new(StatusCode::TOO_MANY_REQUESTS, message).into_response();
        };
        if !app.codes.redeem(&login.token) {
            warn!("a sign-in used a wrong token or code");
            // Slow down guessing. A wrong guess keeps its slot for a second.
            tokio::time::sleep(Duration::from_secs(1)).await;
            let message = "Wrong token or code.";
            return ApiError::new(StatusCode::UNAUTHORIZED, message).into_response();
        }
        "a sign-in code"
    };
    info!("the owner signed in with {how}");
    let cookie = format!(
        "{SESSION_COOKIE}={}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age={}",
        app.owner.session(),
        SESSION_MAX_AGE.as_secs()
    );
    (StatusCode::NO_CONTENT, [(SET_COOKIE, cookie)]).into_response()
}

async fn logout() -> Response {
    let cookie = format!("{SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0");
    (StatusCode::NO_CONTENT, [(SET_COOKIE, cookie)]).into_response()
}

#[derive(Serialize)]
struct SignInCode {
    code: String,
    expires_in_seconds: u64,
}

/// Creates a one-time code to sign in on another device.
async fn create_sign_in_code(
    State(app): State<App>,
    Json(Empty {}): Json<Empty>,
) -> Result<Json<SignInCode>, ApiError> {
    let code = app
        .codes
        .create()
        .map_err(|e| internal("cannot create a sign-in code")(e.into()))?;
    Ok(Json(SignInCode {
        code,
        expires_in_seconds: CODE_LIFETIME.as_secs(),
    }))
}

#[derive(Serialize)]
struct GatewayConfigStatus {
    /// Whether tool-permit watches the gateway config of this deployment.
    checked: bool,
    /// What is wrong with the file now. While this is not empty, tool-permit
    /// refuses every message.
    problems: Arc<[String]>,
}

/// Says whether the gateway config passes its check (see
/// [`crate::gateway_config`]).
async fn gateway_config_status(State(app): State<App>) -> Json<GatewayConfigStatus> {
    Json(GatewayConfigStatus {
        checked: app.gateway_config.is_some(),
        problems: match &app.gateway_config {
            Some(watch) => watch.problems(),
            None => Arc::new([]),
        },
    })
}

/// Lets the web app check whether it is signed in.
async fn session() -> StatusCode {
    StatusCode::NO_CONTENT
}

async fn require_owner(
    State(app): State<App>,
    request: axum::extract::Request,
    next: Next,
) -> Response {
    if is_owner(&app.owner, request.headers()) {
        next.run(request).await
    } else {
        ApiError::new(StatusCode::UNAUTHORIZED, "Sign in first.").into_response()
    }
}

fn is_owner(owner: &OwnerToken, headers: &HeaderMap) -> bool {
    if let Some(value) = headers.get(AUTHORIZATION) {
        let token = value.to_str().ok().and_then(|v| v.strip_prefix("Bearer "));
        return token.is_some_and(|token| owner.matches_token(token));
    }
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter_map(|cookies| find_cookie(cookies, SESSION_COOKIE))
        .any(|session| owner.matches_session(session))
}

// ---- Requests ----------------------------------------------------------

#[derive(Deserialize)]
struct ListQuery {
    /// `pending` for pending requests only (oldest first). Otherwise all
    /// requests, newest first.
    status: Option<String>,
    limit: Option<usize>,
}

async fn list_requests(
    State(app): State<App>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Vec<RequestView>>, ApiError> {
    let requests = match query.status.as_deref() {
        None | Some("all") => {
            let limit = query.limit.unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT);
            history(&app, limit).await?
        }
        Some("pending") => app.queue.pending(),
        Some(other) => {
            let message = format!("Unknown status filter {other:?}. Use \"pending\" or \"all\".");
            return Err(ApiError::new(StatusCode::BAD_REQUEST, message));
        }
    };
    Ok(Json(requests.iter().map(RequestView::from).collect()))
}

/// The newest requests, newest first. The store has all of them, but the
/// queue has the newest version of a live request: the journal saves each
/// change a moment later.
async fn history(app: &App, limit: usize) -> Result<Vec<Request>, ApiError> {
    let saved = app
        .store
        .recent(limit)
        .await
        .map_err(internal("cannot read the request history"))?;
    let mut by_id: BTreeMap<RequestId, Request> = saved.into_iter().map(|r| (r.id, r)).collect();
    by_id.extend(app.queue.recent(limit).into_iter().map(|r| (r.id, r)));
    Ok(by_id.into_values().rev().take(limit).collect())
}

/// Finds a request in the queue, or else in the store.
async fn find(app: &App, id: u64) -> Result<Request, ApiError> {
    if let Some(request) = app.queue.get(RequestId(id)) {
        return Ok(request);
    }
    let saved = app
        .store
        .get(RequestId(id))
        .await
        .map_err(internal("cannot read the request history"))?;
    saved.ok_or_else(|| not_found(id))
}

async fn get_request(
    State(app): State<App>,
    Path(id): Path<u64>,
) -> Result<Json<RequestView>, ApiError> {
    Ok(Json(RequestView::from(&find(&app, id).await?)))
}

/// The body of an approval. It is empty, but it must be JSON: browsers do not
/// send JSON across sites without a CORS check, so this blocks cross-site
/// requests.
#[derive(Deserialize)]
struct Approval {}

async fn approve(
    State(app): State<App>,
    Path(id): Path<u64>,
    Json(Approval {}): Json<Approval>,
) -> Result<Json<RequestView>, ApiError> {
    decide(&app, id, Decision::Approve).await
}

#[derive(Deserialize)]
struct Denial {
    #[serde(default)]
    reason: String,
}

async fn deny(
    State(app): State<App>,
    Path(id): Path<u64>,
    Json(denial): Json<Denial>,
) -> Result<Json<RequestView>, ApiError> {
    let reason = denial.reason.trim().to_owned();
    decide(&app, id, Decision::Deny { reason }).await
}

async fn decide(app: &App, id: u64, decision: Decision) -> Result<Json<RequestView>, ApiError> {
    let already_final =
        || ApiError::new(StatusCode::CONFLICT, "This request already has a decision.");
    match app.queue.decide(RequestId(id), decision) {
        Ok(()) => {}
        Err(DecideError::AlreadyFinal { .. }) => return Err(already_final()),
        // Only the store has old requests, and their status is final.
        Err(DecideError::NotFound(_)) => {
            find(app, id).await?;
            return Err(already_final());
        }
    }
    Ok(Json(RequestView::from(&find(app, id).await?)))
}

fn not_found(id: u64) -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, format!("No request with ID {id}."))
}

/// Maps an internal error to a 500 response, and logs it. `what` says what
/// failed, for example "cannot read the request history".
fn internal(what: &'static str) -> impl Fn(anyhow::Error) -> ApiError {
    move |e| {
        error!("{what}: {e:#}");
        let message = format!("tool-permit {what}. See its log.");
        ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, message)
    }
}

// ---- Push notifications ------------------------------------------------

#[derive(Serialize)]
struct PushStatus {
    /// The public VAPID key, for `PushManager.subscribe`.
    key: String,
    /// How many devices get notifications.
    devices: usize,
}

async fn push_status(State(app): State<App>) -> Result<Json<PushStatus>, ApiError> {
    let devices = app
        .store
        .subscriptions()
        .await
        .map_err(internal("cannot read the devices"))?
        .len();
    Ok(Json(PushStatus {
        key: app.push.public_key().to_owned(),
        devices,
    }))
}

/// Adds the device of a browser subscription (`PushSubscription.toJSON()`).
async fn subscribe(
    State(app): State<App>,
    Json(subscription): Json<Subscription>,
) -> Result<StatusCode, ApiError> {
    push::check(&subscription).map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    app.store
        .add_subscription(&subscription)
        .await
        .map_err(internal("cannot save the device"))?;
    info!(endpoint = %subscription.endpoint, "a device turned on notifications");
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct Unsubscribe {
    endpoint: String,
}

async fn unsubscribe(
    State(app): State<App>,
    Json(device): Json<Unsubscribe>,
) -> Result<StatusCode, ApiError> {
    app.store
        .remove_subscription(&device.endpoint)
        .await
        .map_err(internal("cannot remove the device"))?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
struct PushTest {
    /// How many devices got the test notification.
    sent: usize,
}

#[derive(Deserialize)]
struct Empty {}

/// Sends a test notification to each device.
async fn push_test(
    State(app): State<App>,
    Json(Empty {}): Json<Empty>,
) -> Result<Json<PushTest>, ApiError> {
    let message = Message {
        title: "tool-permit test".into(),
        body: "Notifications work on this device.".into(),
        url: "/".into(),
        tag: "test".into(),
    };
    let sent = app
        .push
        .send_to_all(&message)
        .await
        .map_err(internal("cannot send notifications"))?;
    Ok(Json(PushTest { sent }))
}

// ---- Events ------------------------------------------------------------

/// Sends an event for each change in the queue: `created`, `finished` or
/// `result`, with the request ID as data. After `resync`, the client must
/// load all requests again, because it missed some events.
async fn events(State(app): State<App>) -> Sse<impl Stream<Item = Result<sse::Event, Infallible>>> {
    let stream = BroadcastStream::new(app.queue.subscribe()).map(|event| {
        Ok(match event {
            Ok(event) => {
                let (name, RequestId(id)) = match event {
                    Event::Created(id) => ("created", id),
                    Event::Finished(id) => ("finished", id),
                    Event::ResultRecorded(id) => ("result", id),
                };
                sse::Event::default()
                    .event(name)
                    .data(json!({ "id": id }).to_string())
            }
            Err(BroadcastStreamRecvError::Lagged(_)) => {
                sse::Event::default().event("resync").data("{}")
            }
        })
    });
    Sse::new(stream).keep_alive(KeepAlive::default())
}

// ---- JSON views --------------------------------------------------------

/// A request as the API shows it.
#[derive(Serialize)]
struct RequestView {
    id: u64,
    agent: Option<String>,
    server: Option<String>,
    action: ActionView,
    /// The MCP session ID, if the client has a session.
    session: Option<String>,
    /// `pending`, `approved`, `denied`, `expired` or `abandoned`.
    status: &'static str,
    /// The owner's reason for a denial.
    reason: Option<String>,
    /// The rule of the policy that decided the request, if no owner did.
    rule: Option<String>,
    /// What the tool server asked before the agent sent this call: the JSON
    /// text of its `inputRequests`, if tool-permit saw it.
    question: Option<String>,
    created: String,
    finished: Option<String>,
    /// The tool result, after the tool ran.
    result: Option<Value>,
}

/// The action of a request. `input_responses` and `request_state` are for a
/// call that retries after the tool server asked for more input. They are
/// text: `input_responses` is the JSON that the agent sent, and the browser
/// shows it as it is.
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum ActionView {
    CallTool {
        tool: String,
        arguments: Vec<ArgumentView>,
        input_responses: Option<String>,
        request_state: Option<String>,
    },
    ReadResource {
        uri: String,
        input_responses: Option<String>,
        request_state: Option<String>,
    },
    GetPrompt {
        name: String,
        arguments: Vec<ArgumentView>,
        input_responses: Option<String>,
        request_state: Option<String>,
    },
    Message {
        method: String,
        params: Option<String>,
        extras: Vec<Extra>,
        id: Option<String>,
        part: Option<String>,
        params_size: Option<u64>,
        id_size: Option<u64>,
        extras_omitted: u64,
    },
    ShortenedCall {
        method: String,
        name: Option<String>,
        params: String,
        params_size: u64,
    },
}

impl From<&Request> for RequestView {
    fn from(request: &Request) -> Self {
        let call = &request.call;
        let action = match &call.action {
            Action::CallTool {
                name,
                arguments,
                input_responses,
                request_state,
            } => ActionView::CallTool {
                tool: name.clone(),
                arguments: argument_views(arguments),
                input_responses: input_responses.clone(),
                request_state: request_state.clone(),
            },
            Action::ReadResource {
                uri,
                input_responses,
                request_state,
            } => ActionView::ReadResource {
                uri: uri.clone(),
                input_responses: input_responses.clone(),
                request_state: request_state.clone(),
            },
            Action::GetPrompt {
                name,
                arguments,
                input_responses,
                request_state,
            } => ActionView::GetPrompt {
                name: name.clone(),
                arguments: argument_views(arguments),
                input_responses: input_responses.clone(),
                request_state: request_state.clone(),
            },
            Action::Message {
                method,
                params,
                extras,
                id,
                part,
                params_size,
                id_size,
                extras_omitted,
                ..
            } => ActionView::Message {
                method: method.clone(),
                params: params.clone(),
                extras: extras.clone(),
                id: id.clone(),
                part: part.clone(),
                params_size: *params_size,
                id_size: *id_size,
                extras_omitted: *extras_omitted,
            },
            Action::ShortenedCall {
                method,
                name,
                params,
                params_size,
            } => ActionView::ShortenedCall {
                method: method.clone(),
                name: name.clone(),
                params: params.clone(),
                params_size: *params_size,
            },
        };
        Self {
            id: request.id.0,
            agent: call.agent.clone(),
            server: call.server.clone(),
            action,
            session: call
                .correlation
                .as_ref()
                .and_then(|c| c.session.clone())
                .or_else(|| match &call.action {
                    Action::Message { session, .. } => session.clone(),
                    _ => None,
                }),
            status: request.status.name(),
            reason: request.status.reason().map(str::to_owned),
            rule: request.rule.clone(),
            question: call.question.clone(),
            created: timestamp(request.created),
            finished: request.finished.map(timestamp),
            // The gateway sends JSON. Keep anything else as a string.
            result: request.result.as_ref().map(|raw| {
                serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.clone()))
            }),
        }
    }
}

/// One top-level argument of a call. The browser never parses an argument
/// value: it shows `text`, and marks the value when `kind` is not `string`.
/// So the string `"false"` and the boolean `false` look different, and a
/// number is shown with every digit that the agent sent, not as a JavaScript
/// number.
#[derive(Serialize, Debug, PartialEq)]
struct ArgumentView {
    /// The name of the argument. `None` for arguments that are not an object
    /// (only an old row has those). An argument can have an empty name.
    key: Option<String>,
    /// `string`, `number`, `boolean`, `null`, `array` or `object`.
    kind: &'static str,
    /// The string itself for a string. For any other value, its JSON text.
    text: String,
}

fn argument_views(arguments: &Value) -> Vec<ArgumentView> {
    match arguments {
        Value::Object(map) => map
            .iter()
            .map(|(key, value)| argument_view(Some(key), value))
            .collect(),
        Value::Null => vec![],
        // The hook refuses arguments that are not an object, but a request
        // that an older version saved can have them. Show them as they are.
        other => vec![argument_view(None, other)],
    }
}

fn argument_view(key: Option<&str>, value: &Value) -> ArgumentView {
    let (kind, text) = match value {
        Value::String(text) => ("string", text.clone()),
        Value::Number(number) => ("number", number.to_string()),
        Value::Bool(flag) => ("boolean", flag.to_string()),
        Value::Null => ("null", "null".to_owned()),
        Value::Array(_) => ("array", value.to_string()),
        Value::Object(_) => ("object", value.to_string()),
    };
    ArgumentView {
        key: key.map(str::to_owned),
        kind,
        text,
    }
}

fn timestamp(time: SystemTime) -> String {
    humantime::format_rfc3339_millis(time).to_string()
}

// ---- Errors and headers ------------------------------------------------

/// An error as JSON: `{"error": "..."}`.
struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

/// Adds security headers to every response. Tool arguments come from agents
/// and are not trusted, so the app allows only its own scripts, and no other
/// site can frame the approval buttons.
async fn security_headers(mut response: Response) -> Response {
    const HEADERS: [(&str, &str); 4] = [
        (
            "content-security-policy",
            "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; \
             frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        ),
        ("x-frame-options", "DENY"),
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "no-referrer"),
    ];
    let headers = response.headers_mut();
    for (name, value) in HEADERS {
        headers.insert(
            HeaderName::from_static(name),
            HeaderValue::from_static(value),
        );
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(key: &str, kind: &'static str, text: &str) -> ArgumentView {
        ArgumentView {
            key: Some(key.into()),
            kind,
            text: text.into(),
        }
    }

    #[test]
    fn a_string_and_the_value_it_spells_have_different_kinds() {
        let arguments: Value = serde_json::from_str(
            r#"{"as_text": "false", "as_flag": false, "n_text": "42", "n": 42, "nothing": null, "word": "null"}"#,
        )
        .unwrap();
        let views = argument_views(&arguments);
        let find = |key: &str| {
            views
                .iter()
                .find(|view| view.key.as_deref() == Some(key))
                .unwrap()
        };
        assert_eq!(*find("as_text"), view("as_text", "string", "false"));
        assert_eq!(*find("as_flag"), view("as_flag", "boolean", "false"));
        assert_eq!(*find("n_text"), view("n_text", "string", "42"));
        assert_eq!(*find("n"), view("n", "number", "42"));
        assert_eq!(*find("nothing"), view("nothing", "null", "null"));
        assert_eq!(*find("word"), view("word", "string", "null"));
    }

    #[test]
    fn a_number_keeps_every_digit_that_the_agent_sent() {
        // 2^53 + 1 is the first integer that a JavaScript number cannot hold.
        let arguments: Value = serde_json::from_str(
            r#"{"id": 9007199254740993, "max": 18446744073709551615, "low": -9223372036854775808, "ratio": 0.9235703739085933}"#,
        )
        .unwrap();
        let views = argument_views(&arguments);
        let text = |key: &str| {
            views
                .iter()
                .find(|view| view.key.as_deref() == Some(key))
                .unwrap()
                .text
                .clone()
        };
        assert_eq!(text("id"), "9007199254740993");
        assert_eq!(text("max"), "18446744073709551615");
        assert_eq!(text("low"), "-9223372036854775808");
        // serde_json reads this one one digit wrong without `float_roundtrip`.
        assert_eq!(text("ratio"), "0.9235703739085933");
    }

    #[test]
    fn a_list_or_an_object_is_shown_as_its_json_text() {
        let arguments = serde_json::json!({"to": ["a@example.com"], "opts": {"x": 1, "y": "z"}});
        let views = argument_views(&arguments);
        assert_eq!(views[0], view("opts", "object", r#"{"x":1,"y":"z"}"#));
        assert_eq!(views[1], view("to", "array", r#"["a@example.com"]"#));
    }

    #[test]
    fn no_arguments_and_arguments_that_are_not_an_object() {
        assert!(argument_views(&Value::Null).is_empty());
        assert!(argument_views(&serde_json::json!({})).is_empty());
        let odd = argument_views(&serde_json::json!(["a"]));
        let expected = ArgumentView {
            key: None,
            kind: "array",
            text: r#"["a"]"#.to_owned(),
        };
        assert_eq!(odd, [expected]);
    }
}
