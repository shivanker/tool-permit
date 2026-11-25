//! Integration tests of the HTTP API. Each test starts the API server on
//! localhost, holds calls in the queue as the hook does, and acts as the
//! owner's web app.

use std::time::Duration;

use reqwest::StatusCode;
use reqwest::header::{CONTENT_TYPE, COOKIE, SET_COOKIE};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tool_permit::api;
use tool_permit::auth::OwnerToken;
use tool_permit::gateway_config::{self, Watch};
use tool_permit::push::Push;
use tool_permit::queue::{
    Action, Call, Correlation, Decision, Event, Extra, Place, Queue, RequestId, Status,
};
use tool_permit::store::Store;

const TOKEN: &str = "test-owner-token-0123456789";
const HOUR: Duration = Duration::from_secs(3600);
/// How long a test waits for something that must occur soon.
const SOON: Duration = Duration::from_secs(10);

struct Server {
    queue: Queue,
    base: String,
    http: reqwest::Client,
    /// The data folder, with the VAPID key. Deleted at the end of the test.
    _data: tempfile::TempDir,
}

impl Server {
    async fn start() -> Self {
        Self::with_store(Store::in_memory().await.unwrap()).await
    }

    /// Starts a server with an existing store, as tool-permit does when it
    /// restarts.
    async fn with_store(store: Store) -> Self {
        Self::start_with(store, None).await
    }

    /// Starts a server that watches a gateway config file.
    async fn with_gateway_config(path: &std::path::Path) -> Self {
        let watch = Watch::with_settle(path, HOUR, Duration::ZERO);
        Self::start_with(Store::in_memory().await.unwrap(), Some(watch)).await
    }

    async fn start_with(store: Store, gateway_config: Option<Watch>) -> Self {
        let queue = store.start_queue(HOUR).await.unwrap();
        let data = tempfile::tempdir().unwrap();
        let contact = "mailto:owner@example.com".to_owned();
        let push = Push::new(data.path(), contact, store.clone()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let owner = OwnerToken::new(TOKEN).unwrap();
        let router = api::router(queue.clone(), store, push, owner, gateway_config);
        tokio::spawn(api::serve(listener, router));
        Self {
            queue,
            base,
            http: reqwest::Client::new(),
            _data: data,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    /// A GET request as the owner.
    fn get(&self, path: &str) -> reqwest::RequestBuilder {
        self.http.get(self.url(path)).bearer_auth(TOKEN)
    }

    /// A POST request with a JSON body, as the owner.
    fn post(&self, path: &str, body: Value) -> reqwest::RequestBuilder {
        self.http
            .post(self.url(path))
            .bearer_auth(TOKEN)
            .json(&body)
    }

    /// Holds a call, as the hook does. Returns the request ID and the task
    /// that waits for the decision.
    async fn hold(&self, tool: &str) -> (RequestId, JoinHandle<Status>) {
        let mut events = self.queue.subscribe();
        let task = tokio::spawn({
            let queue = self.queue.clone();
            let call = call(tool);
            async move { queue.ask(call).await }
        });
        let created = async {
            loop {
                if let Event::Created(id) = events.recv().await.unwrap() {
                    return id;
                }
            }
        };
        let id = timeout(SOON, created)
            .await
            .expect("no request was created");
        (id, task)
    }
}

fn call(tool: &str) -> Call {
    Call {
        agent: Some("inbox-triage".into()),
        server: Some("gmail".into()),
        question: None,
        action: Action::CallTool {
            name: tool.into(),
            arguments: json!({"to": "billing@example.com", "subject": "Re: Invoice"}),
            input_responses: None,
            request_state: None,
        },
        correlation: Some(Correlation {
            session: Some("session-1".into()),
            started: format!("start-{tool}"),
        }),
    }
}

async fn json(response: reqwest::Response) -> Value {
    response.json().await.unwrap()
}

/// Every route of the approval API that only the owner may use: all of
/// them except health, sign-in and sign-out. A route added to the router
/// must be added here too.
fn owner_routes(id: RequestId) -> Vec<(reqwest::Method, String, Option<Value>)> {
    use reqwest::Method;
    let device =
        json!({"endpoint": "https://push.example.com/1", "keys": {"p256dh": "x", "auth": "y"}});
    vec![
        (Method::GET, "/api/session".into(), None),
        (Method::POST, "/api/sign-in-codes".into(), Some(json!({}))),
        (Method::GET, "/api/requests".into(), None),
        (Method::GET, "/api/requests?status=pending".into(), None),
        (Method::GET, format!("/api/requests/{id}"), None),
        (
            Method::POST,
            format!("/api/requests/{id}/approve"),
            Some(json!({})),
        ),
        (
            Method::POST,
            format!("/api/requests/{id}/deny"),
            Some(json!({"reason": "no"})),
        ),
        (Method::GET, "/api/events".into(), None),
        (Method::GET, "/api/push".into(), None),
        (Method::POST, "/api/push/subscriptions".into(), Some(device)),
        (
            Method::DELETE,
            "/api/push/subscriptions".into(),
            Some(json!({"endpoint": "https://push.example.com/1"})),
        ),
        (Method::POST, "/api/push/test".into(), Some(json!({}))),
        (Method::GET, "/api/gateway-config".into(), None),
    ]
}

#[tokio::test]
async fn every_owner_route_refuses_anyone_else() {
    let server = Server::start().await;
    let (id, task) = server.hold("send_email").await;

    // The session of another deployment: a valid session, for another token.
    let other = OwnerToken::new("another-owner-token-0123456789").unwrap();
    let other_session = format!("tool_permit_session={}", other.session());
    let not_the_owner: [(&str, Option<(&str, String)>); 7] = [
        ("no credentials", None),
        (
            "a wrong bearer token",
            Some(("authorization", "Bearer not-the-owner-token-0123".into())),
        ),
        (
            "an agent key",
            Some((
                "authorization",
                "Bearer tp_0123456789abcdef0123456789abcdef".into(),
            )),
        ),
        (
            "the token without Bearer",
            Some(("authorization", TOKEN.into())),
        ),
        (
            "a wrong session cookie",
            Some(("cookie", "tool_permit_session=wrong".into())),
        ),
        (
            "another deployment's session",
            Some(("cookie", other_session)),
        ),
        (
            "an empty session cookie",
            Some(("cookie", "tool_permit_session=".into())),
        ),
    ];
    for (method, path, body) in owner_routes(id) {
        for (who, credential) in &not_the_owner {
            let mut request = server.http.request(method.clone(), server.url(&path));
            if let Some((name, value)) = credential {
                request = request.header(*name, value);
            }
            if let Some(body) = &body {
                request = request.json(body);
            }
            let response = timeout(SOON, request.send()).await.unwrap().unwrap();
            assert_eq!(
                response.status(),
                StatusCode::UNAUTHORIZED,
                "{method} {path} with {who}"
            );
        }
    }

    // None of the refused decisions changed the request.
    assert_eq!(server.queue.get(id).unwrap().status, Status::Pending);
    assert!(!task.is_finished());

    // The owner, with the token or with the session cookie, gets in.
    let session = format!(
        "tool_permit_session={}",
        OwnerToken::new(TOKEN).unwrap().session()
    );
    let with_cookie = server
        .http
        .get(server.url("/api/session"))
        .header(COOKIE, session);
    let with_cookie = with_cookie.send().await.unwrap();
    assert_eq!(with_cookie.status(), StatusCode::NO_CONTENT);
    let with_token = server.get("/api/session").send().await.unwrap();
    assert_eq!(with_token.status(), StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn the_api_says_what_is_wrong_with_the_gateway_config() {
    // A server that watches no file says so.
    let server = Server::start().await;
    let status = json(server.get("/api/gateway-config").send().await.unwrap()).await;
    assert_eq!(status, json!({"checked": false, "problems": []}));

    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("config.yaml");
    std::fs::write(&path, gateway_config::SHIPPED).unwrap();
    let server = Server::with_gateway_config(&path).await;
    let status = json(server.get("/api/gateway-config").send().await.unwrap()).await;
    assert_eq!(status, json!({"checked": true, "problems": []}));

    // An edit loses the hook block. The API follows the file.
    let without_hook = gateway_config::SHIPPED.replace("mcpGuardrails:", "mcpGuardrailsOff:");
    std::fs::write(&path, without_hook).unwrap();
    let status = json(server.get("/api/gateway-config").send().await.unwrap()).await;
    assert_eq!(
        status,
        json!({"checked": true, "problems": [
            "`mcp.policies.mcpGuardrails` is missing",
            "`mcp.policies.mcpGuardrailsOff` is not in the shipped config",
        ]})
    );
}

#[tokio::test]
async fn the_api_needs_the_owner() {
    let server = Server::start().await;

    let health = server.http.get(server.url("/api/health")).send().await;
    assert_eq!(health.unwrap().status(), StatusCode::OK);

    let anonymous = server.http.get(server.url("/api/requests")).send().await;
    let anonymous = anonymous.unwrap();
    assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(json(anonymous).await, json!({"error": "Sign in first."}));

    let wrong = server.http.get(server.url("/api/requests"));
    let wrong = wrong.bearer_auth("not-the-owner-token-0123").send().await;
    assert_eq!(wrong.unwrap().status(), StatusCode::UNAUTHORIZED);

    let owner = server.get("/api/requests").send().await.unwrap();
    assert_eq!(owner.status(), StatusCode::OK);
    assert_eq!(json(owner).await, json!([]));
}

#[tokio::test]
async fn wrong_sign_ins_cannot_run_in_parallel() {
    let server = Server::start().await;
    let login = |token: &str| {
        server
            .http
            .post(server.url("/api/login"))
            .json(&json!({ "token": token }))
    };

    // Twenty wrong guesses, wrong codes and wrong tokens, all at once.
    let mut guesses = tokio::task::JoinSet::new();
    for n in 0..20 {
        let guess = login(if n % 2 == 0 {
            "ABCD-EFGH"
        } else {
            "wrong-token-0123456789"
        });
        guesses.spawn(async move { guess.send().await.unwrap().status() });
    }
    let statuses = timeout(SOON, guesses.join_all()).await.unwrap();
    let checked = statuses.iter().filter(|s| **s == StatusCode::UNAUTHORIZED);
    let refused = statuses
        .iter()
        .filter(|s| **s == StatusCode::TOO_MANY_REQUESTS);
    let (checked, refused) = (checked.count(), refused.count());
    assert_eq!(checked + refused, 20, "{statuses:?}");
    // Only a few were checked; the others were refused without a check.
    assert!(checked <= api::SIGN_IN_SLOTS, "{statuses:?}");

    // The slots free up after a second, and the owner gets in.
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let owner = login(TOKEN).send().await.unwrap();
    assert_eq!(owner.status(), StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn wrong_guesses_do_not_lock_the_owner_out() {
    let server = Server::start().await;
    let response = server.post("/api/sign-in-codes", json!({})).send().await;
    let code = json(response.unwrap()).await["code"].take();
    let login = |token: &str| {
        server
            .http
            .post(server.url("/api/login"))
            .json(&json!({ "token": token }))
    };

    // More wrong guesses than there are slots. A guess that gets a slot is
    // answered after a second, so the first answer is a refusal, and it
    // means that guesses hold all the slots.
    let mut guesses = tokio::task::JoinSet::new();
    for _ in 0..=api::SIGN_IN_SLOTS {
        let guess = login("ABCD-EFGH");
        guesses.spawn(async move { guess.send().await.unwrap().status() });
    }
    let first = timeout(SOON, guesses.join_next()).await.unwrap().unwrap();
    assert_eq!(first.unwrap(), StatusCode::TOO_MANY_REQUESTS);

    // The right code gets no check now, but the owner token does.
    let code = code.as_str().unwrap();
    let by_code = login(code).send().await.unwrap();
    assert_eq!(by_code.status(), StatusCode::TOO_MANY_REQUESTS);
    let owner = login(TOKEN).send().await.unwrap();
    assert_eq!(owner.status(), StatusCode::NO_CONTENT);
    let cookie = owner.headers()[SET_COOKIE].to_str().unwrap();
    assert!(cookie.starts_with("tool_permit_session="), "{cookie}");
    // The slots were still full after both.
    let last = login("ABCD-EFGH").send().await.unwrap();
    assert_eq!(last.status(), StatusCode::TOO_MANY_REQUESTS);

    // The refusal did not use up the code.
    timeout(SOON, guesses.join_all()).await.unwrap();
    let by_code = login(code).send().await.unwrap();
    assert_eq!(by_code.status(), StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn signing_in_sets_a_session_cookie() {
    let server = Server::start().await;
    let login = |token: &str| {
        server
            .http
            .post(server.url("/api/login"))
            .json(&json!({ "token": token }))
            .send()
    };

    let wrong = login("not-the-owner-token-0123").await.unwrap();
    assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);
    assert!(wrong.headers().get(SET_COOKIE).is_none());

    let signed_in = login(TOKEN).await.unwrap();
    assert_eq!(signed_in.status(), StatusCode::NO_CONTENT);
    let cookie = signed_in.headers()[SET_COOKIE].to_str().unwrap();
    for attribute in ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"] {
        assert!(cookie.contains(attribute), "{cookie}");
    }
    assert!(
        !cookie.contains(TOKEN),
        "the cookie must not contain the token"
    );

    let pair = cookie.split(';').next().unwrap();
    let session = server.http.get(server.url("/api/session"));
    let session = session.header(COOKIE, pair).send().await.unwrap();
    assert_eq!(session.status(), StatusCode::NO_CONTENT);

    let logout = server.http.post(server.url("/api/logout")).send().await;
    let cleared = logout.unwrap().headers()[SET_COOKIE]
        .to_str()
        .unwrap()
        .to_owned();
    assert!(cleared.contains("Max-Age=0"), "{cleared}");
}

#[tokio::test]
async fn the_owner_approves_a_held_call() {
    let server = Server::start().await;
    let (id, held) = server.hold("send_email").await;

    let pending = server.get("/api/requests?status=pending").send().await;
    let pending = json(pending.unwrap()).await;
    let request = &pending[0];
    assert_eq!(pending.as_array().unwrap().len(), 1);
    assert_eq!(request["id"], json!(id.0));
    assert_eq!(request["agent"], "inbox-triage");
    assert_eq!(request["server"], "gmail");
    assert_eq!(request["status"], "pending");
    assert_eq!(request["session"], "session-1");
    assert_eq!(
        request["action"],
        json!({
            "kind": "call_tool",
            "tool": "send_email",
            "arguments": [
                {"key": "subject", "kind": "string", "text": "Re: Invoice"},
                {"key": "to", "kind": "string", "text": "billing@example.com"},
            ],
            "input_responses": null,
            "request_state": null,
        })
    );
    assert!(request["created"].as_str().unwrap().ends_with('Z'));
    assert_eq!(request["finished"], Value::Null);

    let path = format!("/api/requests/{}/approve", id.0);
    let approved = server.post(&path, json!({})).send().await.unwrap();
    assert_eq!(approved.status(), StatusCode::OK);
    let approved = json(approved).await;
    assert_eq!(approved["status"], "approved");
    assert!(approved["finished"].is_string());
    assert_eq!(
        timeout(SOON, held).await.unwrap().unwrap(),
        Status::Approved
    );

    // A decision is final.
    let again = server.post(&path, json!({})).send().await.unwrap();
    assert_eq!(again.status(), StatusCode::CONFLICT);
    let pending = server.get("/api/requests?status=pending").send().await;
    assert_eq!(json(pending.unwrap()).await, json!([]));
}

#[tokio::test]
async fn the_owner_denies_a_held_call_with_a_reason() {
    let server = Server::start().await;
    let (id, held) = server.hold("delete_email").await;

    let path = format!("/api/requests/{}/deny", id.0);
    let body = json!({"reason": "  agents may never delete email  "});
    let denied = server.post(&path, body).send().await.unwrap();
    assert_eq!(denied.status(), StatusCode::OK);

    let expected = Status::Denied {
        reason: "agents may never delete email".into(),
    };
    assert_eq!(timeout(SOON, held).await.unwrap().unwrap(), expected);
    let request = server.get(&format!("/api/requests/{}", id.0)).send().await;
    let request = json(request.unwrap()).await;
    assert_eq!(request["status"], "denied");
    assert_eq!(request["reason"], "agents may never delete email");
    assert_eq!(
        request["rule"],
        Value::Null,
        "the owner decided, not a rule"
    );
}

#[tokio::test]
async fn a_decision_needs_a_json_body() {
    let server = Server::start().await;
    let (id, held) = server.hold("send_email").await;

    // A cross-site form can send this, so the API refuses it.
    let form = server
        .http
        .post(server.url(&format!("/api/requests/{}/approve", id.0)))
        .bearer_auth(TOKEN)
        .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body("confirm=yes")
        .send()
        .await
        .unwrap();
    assert_eq!(form.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(server.queue.get(id).unwrap().status, Status::Pending);
    assert!(!held.is_finished());
}

#[tokio::test]
async fn an_unknown_request_is_not_found() {
    let server = Server::start().await;

    let missing = server.get("/api/requests/999").send().await.unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        json(missing).await,
        json!({"error": "No request with ID 999."})
    );
    let approve = server.post("/api/requests/999/approve", json!({}));
    let approve = approve.send().await.unwrap();
    assert_eq!(approve.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn the_history_lists_the_newest_request_first() {
    let server = Server::start().await;
    let (first, _) = server.hold("search_emails").await;
    let (second, _) = server.hold("send_email").await;
    let path = format!("/api/requests/{}/approve", first.0);
    server.post(&path, json!({})).send().await.unwrap();

    let all = json(server.get("/api/requests").send().await.unwrap()).await;
    let ids: Vec<_> = all
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].clone())
        .collect();
    assert_eq!(ids, [json!(second.0), json!(first.0)]);
    let limited = server.get("/api/requests?limit=1").send().await.unwrap();
    assert_eq!(json(limited).await.as_array().unwrap().len(), 1);
    let bad = server
        .get("/api/requests?status=nope")
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);
}

/// Holds a call with these arguments, and returns its `action` as the API
/// shows it.
async fn action_of_call_with(server: &Server, arguments: &str) -> Value {
    let call = Call {
        agent: Some("inbox-triage".into()),
        server: Some("gmail".into()),
        question: None,
        action: Action::CallTool {
            name: "set_flags".into(),
            // Read the text as the hook does, so a number is read as it is.
            arguments: serde_json::from_str(arguments).unwrap(),
            input_responses: None,
            request_state: None,
        },
        correlation: None,
    };
    let rule = r#"defaults."tools/call" = "allow""#;
    let id = server.queue.record_decided(call, Decision::Approve, rule);
    let shown = server.get(&format!("/api/requests/{id}")).send().await;
    json(shown.unwrap()).await["action"].clone()
}

#[tokio::test]
async fn a_string_and_the_value_it_spells_look_different_in_the_api() {
    let server = Server::start().await;
    let action = action_of_call_with(
        &server,
        r#"{"as_text": "false", "as_flag": false, "n_text": "7", "n": 7, "none": null}"#,
    )
    .await;
    assert_eq!(
        action["arguments"],
        json!([
            {"key": "as_flag", "kind": "boolean", "text": "false"},
            {"key": "as_text", "kind": "string", "text": "false"},
            {"key": "n", "kind": "number", "text": "7"},
            {"key": "n_text", "kind": "string", "text": "7"},
            {"key": "none", "kind": "null", "text": "null"},
        ])
    );
}

#[tokio::test]
async fn a_big_number_is_shown_exactly() {
    let server = Server::start().await;
    // 2^53 + 1: a JavaScript number would show it as 9007199254740992.
    let action = action_of_call_with(&server, r#"{"id": 9007199254740993}"#).await;
    assert_eq!(
        action["arguments"],
        json!([{"key": "id", "kind": "number", "text": "9007199254740993"}])
    );
    // The API sends the number as text, so no JSON reader can change it.
    let raw = server.get("/api/requests?limit=1").send().await.unwrap();
    let raw = raw.text().await.unwrap();
    assert!(raw.contains(r#""text":"9007199254740993""#), "{raw}");
}

#[tokio::test]
async fn a_prompt_and_a_retry_show_every_field_as_text() {
    let server = Server::start().await;
    let answers = r#"{ "q1": {"action": "accept", "content": {"n": 18446744073709551617}} }"#;
    let calls = [
        Action::GetPrompt {
            name: "summarize".into(),
            arguments: json!({"topic": "invoices", "count": 3}),
            input_responses: None,
            request_state: None,
        },
        Action::CallTool {
            name: "send_email".into(),
            arguments: json!({}),
            input_responses: Some(answers.into()),
            request_state: Some("opaque <b>state</b>".into()),
        },
        Action::ReadResource {
            uri: "mem://inbox/1".into(),
            input_responses: Some(answers.into()),
            request_state: Some("s".into()),
        },
    ];
    let mut shown = Vec::new();
    for action in calls {
        let call = Call {
            agent: Some("inbox-triage".into()),
            server: Some("gmail".into()),
            question: None,
            action,
            correlation: None,
        };
        let rule = r#"defaults."*" = "allow""#;
        let id = server.queue.record_decided(call, Decision::Approve, rule);
        let request = server.get(&format!("/api/requests/{id}")).send().await;
        shown.push(json(request.unwrap()).await["action"].clone());
    }
    assert_eq!(
        shown[0],
        json!({
            "kind": "get_prompt",
            "name": "summarize",
            "arguments": [
                {"key": "count", "kind": "number", "text": "3"},
                {"key": "topic", "kind": "string", "text": "invoices"},
            ],
            "input_responses": null,
            "request_state": null,
        })
    );
    // The answers are text, exactly as the agent sent them, even a number that
    // is too big for a JavaScript number. The state is text too.
    assert_eq!(
        shown[1],
        json!({
            "kind": "call_tool",
            "tool": "send_email",
            "arguments": [],
            "input_responses": answers,
            "request_state": "opaque <b>state</b>",
        })
    );
    assert_eq!(
        shown[2],
        json!({
            "kind": "read_resource",
            "uri": "mem://inbox/1",
            "input_responses": answers,
            "request_state": "s",
        })
    );
}

#[tokio::test]
async fn a_request_shows_what_the_tool_server_asked() {
    let server = Server::start().await;
    let question =
        r#"{"q1":{"method":"elicitation/create","params":{"message":"Which <b>account</b>?"}}}"#;
    let asked = Call {
        question: Some(question.into()),
        ..call("send_email")
    };
    let rule = r#"defaults."tools/call" = "allow""#;
    let with = server.queue.record_decided(asked, Decision::Approve, rule);
    let without = server
        .queue
        .record_decided(call("send_email"), Decision::Approve, rule);

    // The question is text, exactly as the tool server sent it.
    let shown = server.get(&format!("/api/requests/{with}")).send().await;
    assert_eq!(json(shown.unwrap()).await["question"], question);
    let shown = server.get(&format!("/api/requests/{without}")).send().await;
    assert_eq!(json(shown.unwrap()).await["question"], Value::Null);
}

#[tokio::test]
async fn a_message_request_shows_its_method_params_and_extras() {
    let server = Server::start().await;
    let deny = Decision::Deny {
        reason: String::new(),
    };
    let call = Call {
        agent: Some("inbox-triage".into()),
        server: None,
        question: None,
        action: Action::Message {
            method: "tasks/update".into(),
            params: Some(r#"{"taskId": "t-1"}"#.into()),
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
    };
    let rule = r#"agents.inbox-triage."tasks/update" = "deny""#;
    let id = server.queue.record_decided(call, deny, rule);

    let shown = server.get(&format!("/api/requests/{id}")).send().await;
    let shown = json(shown.unwrap()).await;
    assert_eq!(
        shown["action"],
        json!({
            "kind": "message",
            "method": "tasks/update",
            "params": r#"{"taskId": "t-1"}"#,
            "extras": [
                {"place": "header", "name": "x-extra", "value": "value", "full_size": null}
            ],
            "id": null,
            "part": null,
            "params_size": null,
            "id_size": null,
            "extras_omitted": 0,
        })
    );
    assert_eq!(shown["status"], "denied");
    // A rule decided it, so the owner gave no reason.
    assert_eq!(shown["reason"], "");
    assert_eq!(shown["rule"], rule);
}

#[tokio::test]
async fn a_refused_request_that_was_too_big_says_what_was_left_out() {
    let server = Server::start().await;
    let long = "a".repeat(100_000);
    let refused = |action| {
        let deny = Decision::Deny {
            reason: String::new(),
        };
        let call = Call {
            action,
            ..call("unused")
        };
        server.queue.record_decided(call, deny, "built-in")
    };

    let id = refused(Action::CallTool {
        name: "send_email".into(),
        arguments: json!({ "body": long }),
        input_responses: None,
        request_state: None,
    });
    let shown = server.get(&format!("/api/requests/{id}")).send().await;
    let shown = json(shown.unwrap()).await;
    let whole = format!(r#"{{"name":"send_email","arguments":{{"body":"{long}"}}}}"#);
    assert_eq!(
        shown["action"],
        json!({
            "kind": "shortened_call",
            "method": "tools/call",
            "name": "send_email",
            "params": whole[..4096],
            "params_size": whole.len(),
        })
    );

    let id = refused(Action::Message {
        method: "no/such-method".into(),
        params: Some(long.clone()),
        extras: vec![
            Extra {
                place: Place::Meta,
                name: "x-key".into(),
                value: long.clone(),
                full_size: None,
            };
            20
        ],
        id: Some(long.clone()),
        part: None,
        session: None,
        params_size: None,
        id_size: None,
        extras_omitted: 0,
    });
    let shown = server.get(&format!("/api/requests/{id}")).send().await;
    let action = json(shown.unwrap()).await["action"].take();
    assert_eq!(action["params"], long[..4096]);
    assert_eq!(action["params_size"], 100_000);
    assert_eq!(action["id"], long[..256]);
    assert_eq!(action["id_size"], 100_000);
    assert_eq!(action["extras"][0]["value"], long[..256]);
    assert_eq!(action["extras"][0]["full_size"], 100_005);
    let kept = action["extras"].as_array().unwrap().len();
    assert_eq!(action["extras_omitted"], 20 - kept);

    // The history reads both from the store, too.
    let all = server.get("/api/requests").send().await.unwrap();
    assert_eq!(json(all).await.as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn events_report_each_change() {
    let server = Server::start().await;
    let mut events = server.get("/api/events").send().await.unwrap();
    assert_eq!(events.status(), StatusCode::OK);
    assert_eq!(events.headers()[CONTENT_TYPE], "text/event-stream");

    let (id, _held) = server.hold("send_email").await;
    let mut seen = String::new();
    let created = format!("event: created\ndata: {{\"id\":{}}}", id.0);
    read_until(&mut events, &mut seen, &created).await;

    let path = format!("/api/requests/{}/approve", id.0);
    server.post(&path, json!({})).send().await.unwrap();
    let finished = format!("event: finished\ndata: {{\"id\":{}}}", id.0);
    read_until(&mut events, &mut seen, &finished).await;
}

/// Reads the event stream until `seen` contains `wanted`.
async fn read_until(events: &mut reqwest::Response, seen: &mut String, wanted: &str) {
    timeout(SOON, async {
        while !seen.contains(wanted) {
            let chunk = events.chunk().await.unwrap().expect("the stream ended");
            seen.push_str(std::str::from_utf8(&chunk).unwrap());
        }
    })
    .await
    .unwrap_or_else(|_| panic!("no {wanted:?} in {seen:?}"));
}

#[tokio::test]
async fn responses_have_security_headers() {
    let server = Server::start().await;
    for path in ["/api/health", "/api/requests", "/"] {
        let response = server.http.get(server.url(path)).send().await.unwrap();
        let headers = response.headers();
        assert_eq!(headers["x-frame-options"], "DENY", "{path}");
        assert_eq!(headers["x-content-type-options"], "nosniff", "{path}");
        let policy = headers["content-security-policy"].to_str().unwrap();
        assert!(
            policy.contains("frame-ancestors 'none'"),
            "{path}: {policy}"
        );
    }
}

/// Waits until the store has the request with this status.
async fn saved_as(store: &Store, id: RequestId, status: Status) {
    timeout(SOON, async {
        while store.get(id).await.unwrap().map(|r| r.status) != Some(status.clone()) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("request {id} was not saved as {status:?}"));
}

#[tokio::test]
async fn the_history_survives_a_restart() {
    let store = Store::in_memory().await.unwrap();
    let before = Server::with_store(store.clone()).await;
    let (approved, held) = before.hold("send_email").await;
    let path = format!("/api/requests/{}/approve", approved.0);
    before.post(&path, json!({})).send().await.unwrap();
    held.await.unwrap();
    let (unanswered, _held) = before.hold("delete_email").await;
    saved_as(&store, approved, Status::Approved).await;
    saved_as(&store, unanswered, Status::Pending).await;

    let after = Server::with_store(store).await;
    let history = json(after.get("/api/requests").send().await.unwrap()).await;
    let statuses: Vec<_> = history
        .as_array()
        .unwrap()
        .iter()
        .map(|r| (r["id"].clone(), r["status"].clone()))
        .collect();
    assert_eq!(
        statuses,
        [
            (json!(unanswered.0), json!("abandoned")),
            (json!(approved.0), json!("approved")),
        ]
    );
    let old = after
        .get(&format!("/api/requests/{}", approved.0))
        .send()
        .await;
    assert_eq!(json(old.unwrap()).await["action"]["tool"], "send_email");
    let again = after.post(&path, json!({})).send().await.unwrap();
    assert_eq!(again.status(), StatusCode::CONFLICT);
}

#[tokio::test]
async fn devices_turn_notifications_on_and_off() {
    use base64ct::{Base64UrlUnpadded, Encoding};
    use web_push_native::p256::SecretKey;
    use web_push_native::p256::elliptic_curve::sec1::ToEncodedPoint;

    let server = Server::start().await;
    let status = json(server.get("/api/push").send().await.unwrap()).await;
    let key = Base64UrlUnpadded::decode_vec(status["key"].as_str().unwrap()).unwrap();
    assert_eq!(key.len(), 65, "an uncompressed P-256 public key");
    assert_eq!(status["devices"], 0);

    let device_key = SecretKey::from_slice(&[4; 32]).unwrap().public_key();
    let subscription = json!({
        "endpoint": "https://push.example/device-1",
        "expirationTime": null,
        "keys": {
            "p256dh": Base64UrlUnpadded::encode_string(device_key.to_encoded_point(false).as_bytes()),
            "auth": Base64UrlUnpadded::encode_string(&[5; 16]),
        },
    });
    let added = server.post("/api/push/subscriptions", subscription.clone());
    assert_eq!(added.send().await.unwrap().status(), StatusCode::NO_CONTENT);
    let status = json(server.get("/api/push").send().await.unwrap()).await;
    assert_eq!(status["devices"], 1);

    let mut broken = subscription.clone();
    broken["endpoint"] = json!("http://push.example/not-https");
    let refused = server
        .post("/api/push/subscriptions", broken)
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::BAD_REQUEST);

    let removed = server
        .http
        .delete(server.url("/api/push/subscriptions"))
        .bearer_auth(TOKEN)
        .json(&json!({"endpoint": "https://push.example/device-1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(removed.status(), StatusCode::NO_CONTENT);
    let status = json(server.get("/api/push").send().await.unwrap()).await;
    assert_eq!(status["devices"], 0);

    let test = json(
        server
            .post("/api/push/test", json!({}))
            .send()
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(test, json!({"sent": 0}));
}

#[tokio::test]
async fn a_sign_in_code_signs_in_another_device_once() {
    let server = Server::start().await;
    let created = server.post("/api/sign-in-codes", json!({})).send().await;
    let created = json(created.unwrap()).await;
    assert_eq!(created["expires_in_seconds"], 600);
    let code = created["code"].as_str().unwrap().to_owned();

    let login = |token: String| {
        server
            .http
            .post(server.url("/api/login"))
            .json(&json!({ "token": token }))
            .send()
    };
    let phone = login(code.to_lowercase()).await.unwrap();
    assert_eq!(phone.status(), StatusCode::NO_CONTENT);
    assert!(phone.headers().get(SET_COOKIE).is_some());
    let again = login(code).await.unwrap();
    assert_eq!(again.status(), StatusCode::UNAUTHORIZED);

    let anonymous = server
        .http
        .post(server.url("/api/sign-in-codes"))
        .json(&json!({}));
    let anonymous = anonymous.send().await.unwrap();
    assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
}
