//! The HTTP API of the approval app. The owner lists requests, approves or
//! denies them, and follows changes with server-sent events. The same server
//! serves the web app (see [`crate::web`]).
//!
//! Every route except `/api/health` and `/api/login` needs the owner: either
//! the session cookie from `/api/login`, or `Authorization: Bearer <token>`.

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
use tracing::{info, warn};

use crate::auth::{OwnerToken, SESSION_COOKIE, find_cookie};
use crate::queue::{Action, DecideError, Decision, Event, Queue, Request, RequestId, Status};
use crate::web;

/// How long a session cookie lasts.
const SESSION_MAX_AGE: Duration = Duration::from_secs(365 * 24 * 3600);
/// The default number of requests in a list.
const DEFAULT_LIMIT: usize = 100;
const MAX_LIMIT: usize = 1000;

#[derive(Clone)]
struct App {
    queue: Queue,
    owner: Arc<OwnerToken>,
}

/// The routes of the API and the web app.
pub fn router(queue: Queue, owner: OwnerToken) -> Router {
    let app = App {
        queue,
        owner: Arc::new(owner),
    };
    let owner_only = Router::new()
        .route("/api/session", get(session))
        .route("/api/requests", get(list_requests))
        .route("/api/requests/{id}", get(get_request))
        .route("/api/requests/{id}/approve", post(approve))
        .route("/api/requests/{id}/deny", post(deny))
        .route("/api/events", get(events))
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
    token: String,
}

async fn login(State(app): State<App>, Json(login): Json<Login>) -> Response {
    if !app.owner.matches_token(&login.token) {
        warn!("a sign-in used a wrong owner token");
        // Slow down guessing. Each wrong guess costs the caller a second.
        tokio::time::sleep(Duration::from_secs(1)).await;
        return ApiError::new(StatusCode::UNAUTHORIZED, "Wrong token.").into_response();
    }
    info!("the owner signed in");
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
        None | Some("all") => app
            .queue
            .recent(query.limit.unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT)),
        Some("pending") => app.queue.pending(),
        Some(other) => {
            let message = format!("Unknown status filter {other:?}. Use \"pending\" or \"all\".");
            return Err(ApiError::new(StatusCode::BAD_REQUEST, message));
        }
    };
    Ok(Json(requests.iter().map(RequestView::from).collect()))
}

async fn get_request(
    State(app): State<App>,
    Path(id): Path<u64>,
) -> Result<Json<RequestView>, ApiError> {
    let request = app.queue.get(RequestId(id)).ok_or_else(|| not_found(id))?;
    Ok(Json(RequestView::from(&request)))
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
    decide(&app, id, Decision::Approve)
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
    decide(&app, id, Decision::Deny { reason })
}

fn decide(app: &App, id: u64, decision: Decision) -> Result<Json<RequestView>, ApiError> {
    app.queue
        .decide(RequestId(id), decision)
        .map_err(|error| match error {
            DecideError::NotFound(_) => not_found(id),
            DecideError::AlreadyFinal { .. } => {
                ApiError::new(StatusCode::CONFLICT, "This request already has a decision.")
            }
        })?;
    let request = app.queue.get(RequestId(id)).ok_or_else(|| not_found(id))?;
    Ok(Json(RequestView::from(&request)))
}

fn not_found(id: u64) -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, format!("No request with ID {id}."))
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
    created: String,
    finished: Option<String>,
    /// The tool result, after the tool ran.
    result: Option<Value>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum ActionView {
    CallTool { tool: String, arguments: Value },
    ReadResource { uri: String },
}

impl From<&Request> for RequestView {
    fn from(request: &Request) -> Self {
        let call = &request.call;
        let (status, reason) = match &request.status {
            Status::Pending => ("pending", None),
            Status::Approved => ("approved", None),
            Status::Denied { reason } => ("denied", Some(reason.clone())),
            Status::Expired => ("expired", None),
            Status::Abandoned => ("abandoned", None),
        };
        let action = match &call.action {
            Action::CallTool { name, arguments } => ActionView::CallTool {
                tool: name.clone(),
                arguments: arguments.clone(),
            },
            Action::ReadResource { uri } => ActionView::ReadResource { uri: uri.clone() },
        };
        Self {
            id: request.id.0,
            agent: call.agent.clone(),
            server: call.server.clone(),
            action,
            session: call.correlation.as_ref().and_then(|c| c.session.clone()),
            status,
            reason,
            created: timestamp(request.created),
            finished: request.finished.map(timestamp),
            // The gateway sends JSON. Keep anything else as a string.
            result: request.result.as_ref().map(|raw| {
                serde_json::from_str(raw).unwrap_or_else(|_| Value::String(raw.clone()))
            }),
        }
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
