//! Web Push notifications. When a call waits for approval, tool-permit sends
//! a notification to each device where the owner turned them on.
//!
//! The notification says only who asks for which tool. The arguments load in
//! the app, after the owner signs in. Push services see only encrypted
//! payloads (RFC 8291), signed with the VAPID key of this server (RFC 8292).

use std::io::Write;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, bail};
use axum::http::{HeaderValue, StatusCode, Uri};
use base64ct::{Base64UrlUnpadded, Encoding};
use serde::Serialize;
use tokio::sync::broadcast::error::RecvError;
use tracing::{info, warn};
use web_push_native::jwt_simple::algorithms::{ECDSAP256PublicKeyLike, ES256KeyPair};
use web_push_native::p256::PublicKey;
use web_push_native::{Auth, WebPushBuilder};

use crate::policy::key;
use crate::queue::{Action, Event, Extra, Place, Queue, Request, Status};
use crate::store::{Store, Subscription};

/// How long a push service keeps a notification for a device that is
/// offline. The VAPID signature is valid for the same time, and VAPID allows
/// at most 24 hours.
const TTL: Duration = Duration::from_secs(12 * 3600);

/// The file in the data folder with the private VAPID key.
const KEY_FILE: &str = "vapid-private-key";

/// Sends push notifications. Clones share the same key and connections.
#[derive(Clone)]
pub struct Push {
    inner: Arc<Inner>,
}

struct Inner {
    key: ES256KeyPair,
    public_key: String,
    /// How a push service can contact the operator: a mailto: or https: URL.
    contact: String,
    store: Store,
    http: reqwest::Client,
}

/// The payload of a notification. The service worker (web/public/sw.js)
/// shows it.
#[derive(Debug, PartialEq, Serialize)]
pub struct Message {
    pub title: String,
    pub body: String,
    /// The page that a tap opens.
    pub url: String,
    /// A newer notification with the same tag replaces the older one.
    pub tag: String,
}

impl Message {
    pub fn for_request(request: &Request) -> Self {
        let agent = request.call.agent.as_deref().unwrap_or("An agent");
        let action = match &request.call.action {
            Action::CallTool { name, .. } => format!("use {}", shorten(name, 60)),
            // A URI can carry data, such as a message ID or a search, and
            // the push service and the lock screen would see it.
            Action::ReadResource { .. } => "read a resource".to_owned(),
            Action::GetPrompt { name, .. } => format!("get the prompt {}", shorten(name, 60)),
            Action::Message { method, extras, .. } => describe_message(method, extras),
            // Only a refused call is shortened, and it sends no notification.
            Action::ShortenedCall { method, .. } => format!("send {method}"),
        };
        let server = match &request.call.server {
            Some(server) => format!(" on {server}"),
            None => String::new(),
        };
        Self {
            title: format!("{agent} wants to {action}{server}"),
            body: "Tap to approve or deny.".into(),
            url: format!("/requests/{}", request.id),
            tag: format!("request-{}", request.id),
        }
    }
}

/// What a held message does, in words: the method, and whether it has extras.
/// It never repeats the params or the values of the extras, because a push
/// service sees where a notification goes, and a phone shows it on the lock
/// screen.
fn describe_message(method: &str, extras: &[Extra]) -> String {
    let what = match method {
        key::STREAM => "open a stream of messages".to_owned(),
        key::CLOSE_SESSION => "close its session".to_owned(),
        key::REPLY => "answer the tool server".to_owned(),
        key::REPEAT_INITIALIZE => "start its session again".to_owned(),
        method => format!("send {}", shorten(method, 60)),
    };
    let headers = extras.iter().any(|extra| extra.place == Place::Header);
    let meta = extras.iter().any(|extra| extra.place == Place::Meta);
    let with = match (headers, meta) {
        (true, true) => " with unknown headers and _meta",
        (true, false) => " with unknown headers",
        (false, true) => " with unknown _meta",
        (false, false) => "",
    };
    format!("{what}{with}")
}

fn shorten(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let short: String = text.chars().take(max_chars - 1).collect();
    format!("{short}…")
}

/// What happened to one notification.
enum Delivery {
    Sent,
    /// The device unsubscribed, so the push service no longer knows it.
    Gone,
}

impl Push {
    /// Loads the VAPID key from the data folder, or creates it there. A new
    /// key makes the browsers' old subscriptions useless, so keep the folder.
    pub fn new(data_dir: &Path, contact: String, store: Store) -> anyhow::Result<Self> {
        if !(contact.starts_with("mailto:") || contact.starts_with("https://")) {
            bail!("the push contact must be a mailto: or https: URL, not {contact:?}");
        }
        let key = load_or_create_key(&data_dir.join(KEY_FILE))?;
        let public_key = Base64UrlUnpadded::encode_string(
            &key.public_key().public_key().to_bytes_uncompressed(),
        );
        Ok(Self {
            inner: Arc::new(Inner {
                key,
                public_key,
                contact,
                store,
                http: reqwest::Client::builder()
                    .timeout(Duration::from_secs(30))
                    .build()?,
            }),
        })
    }

    /// The public VAPID key, base64url. Browsers need it to subscribe.
    pub fn public_key(&self) -> &str {
        &self.inner.public_key
    }

    /// Sends a notification for each new request, until the queue is gone.
    /// Follows the queue from the call, not from the first poll.
    pub fn notify_new_requests(self, queue: Queue) -> impl Future<Output = ()> + Send + 'static {
        let mut events = queue.subscribe();
        async move {
            loop {
                match events.recv().await {
                    Ok(Event::Created(id)) => {
                        // A request that a rule decided has nothing to ask.
                        let Some(request) = queue.get(id) else {
                            continue;
                        };
                        if request.status != Status::Pending {
                            continue;
                        }
                        let push = self.clone();
                        tokio::spawn(async move {
                            let message = Message::for_request(&request);
                            if let Err(e) = push.send_to_all(&message).await {
                                warn!(%id, "cannot send push notifications: {e:#}");
                            }
                        });
                    }
                    Ok(_) => {}
                    Err(RecvError::Lagged(missed)) => {
                        warn!(
                            missed,
                            "missed queue events, so some notifications were not sent"
                        );
                    }
                    Err(RecvError::Closed) => return,
                }
            }
        }
    }

    /// Sends the message to each device. Removes devices that unsubscribed.
    /// Returns how many devices got the message.
    pub async fn send_to_all(&self, message: &Message) -> anyhow::Result<usize> {
        let payload = serde_json::to_vec(message)?;
        let mut sent = 0;
        for subscription in self.inner.store.subscriptions().await? {
            match self.send(&subscription, &payload).await {
                Ok(Delivery::Sent) => sent += 1,
                Ok(Delivery::Gone) => {
                    info!(endpoint = %subscription.endpoint, "a device unsubscribed, so it is removed");
                    self.inner
                        .store
                        .remove_subscription(&subscription.endpoint)
                        .await?;
                }
                Err(e) => {
                    warn!(endpoint = %subscription.endpoint, "cannot send a notification: {e:#}")
                }
            }
        }
        Ok(sent)
    }

    async fn send(&self, subscription: &Subscription, payload: &[u8]) -> anyhow::Result<Delivery> {
        let (endpoint, public_key, auth) = parse(subscription)?;
        let mut request = WebPushBuilder::new(endpoint, public_key, auth)
            .with_valid_duration(TTL)
            .with_vapid(&self.inner.key, &self.inner.contact)
            .build(payload.to_vec())
            .context("cannot encrypt the notification")?;
        // Approvals are urgent: phones deliver them at once, not in a batch.
        request
            .headers_mut()
            .insert("urgency", HeaderValue::from_static("high"));
        let response = self
            .inner
            .http
            .execute(reqwest::Request::try_from(request)?)
            .await?;
        match response.status() {
            status if status.is_success() => Ok(Delivery::Sent),
            StatusCode::NOT_FOUND | StatusCode::GONE => Ok(Delivery::Gone),
            status => {
                let body = response.text().await.unwrap_or_default();
                bail!(
                    "the push service answered {status}: {}",
                    shorten(&body, 200)
                )
            }
        }
    }
}

/// Checks a subscription from a browser before the store keeps it.
pub fn check(subscription: &Subscription) -> Result<(), String> {
    parse(subscription)
        .map(|_| ())
        .map_err(|e| format!("{e:#}"))
}

fn parse(subscription: &Subscription) -> anyhow::Result<(Uri, PublicKey, Auth)> {
    let endpoint: Uri = subscription
        .endpoint
        .parse()
        .context("the endpoint is not a URL")?;
    let loopback = matches!(endpoint.host(), Some("127.0.0.1" | "localhost" | "[::1]"));
    match endpoint.scheme_str() {
        Some("https") => {}
        // Only for tests with a local push service.
        Some("http") if loopback => {}
        _ => bail!("the endpoint must be an https URL"),
    }
    let public_key = PublicKey::from_sec1_bytes(&decode(&subscription.keys.p256dh)?)
        .context("the p256dh key is not a P-256 public key")?;
    let auth = decode(&subscription.keys.auth)?;
    let auth: [u8; 16] = auth
        .as_slice()
        .try_into()
        .map_err(|_| anyhow::anyhow!("the auth secret must have 16 bytes, not {}", auth.len()))?;
    Ok((endpoint, public_key, Auth::from(auth)))
}

/// Decodes base64url, with or without padding, as browsers send it.
fn decode(text: &str) -> anyhow::Result<Vec<u8>> {
    Base64UrlUnpadded::decode_vec(text.trim_end_matches('='))
        .map_err(|_| anyhow::anyhow!("a subscription key is not base64url"))
}

fn load_or_create_key(path: &Path) -> anyhow::Result<ES256KeyPair> {
    match std::fs::read_to_string(path) {
        Ok(text) => {
            let bytes = decode(text.trim()).context("the VAPID key file is damaged")?;
            ES256KeyPair::from_bytes(&bytes)
                .map_err(|e| anyhow::anyhow!("the VAPID key file is damaged: {e}"))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let key = ES256KeyPair::generate();
            let text = Base64UrlUnpadded::encode_string(&key.to_bytes());
            // Readable by this user only.
            use std::os::unix::fs::OpenOptionsExt;
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)
                .with_context(|| format!("cannot create {}", path.display()))?;
            writeln!(file, "{text}")?;
            info!(path = %path.display(), "created a VAPID key for push notifications");
            Ok(key)
        }
        Err(e) => Err(e).with_context(|| format!("cannot read {}", path.display())),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use axum::body::Bytes;
    use axum::extract::{Path as UrlPath, State};
    use axum::http::HeaderMap;
    use serde_json::{Value, json};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tokio::time::timeout;
    use web_push_native::p256::SecretKey;
    use web_push_native::p256::elliptic_curve::sec1::ToEncodedPoint;

    use super::*;
    use crate::queue::{Call, Correlation, Decision, RequestId};
    use crate::store::SubscriptionKeys;

    const SOON: Duration = Duration::from_secs(10);
    const CONTACT: &str = "mailto:owner@example.com";

    /// A push service on localhost. It answers 410 for the device `gone`,
    /// and 201 for the others, and reports each request it gets.
    struct FakePushService {
        url: String,
        received: mpsc::UnboundedReceiver<(String, HeaderMap, Bytes)>,
    }

    impl FakePushService {
        async fn start() -> Self {
            type Sender = Arc<Mutex<mpsc::UnboundedSender<(String, HeaderMap, Bytes)>>>;
            async fn receive(
                State(sender): State<Sender>,
                UrlPath(device): UrlPath<String>,
                headers: HeaderMap,
                body: Bytes,
            ) -> StatusCode {
                let status = if device == "gone" {
                    StatusCode::GONE
                } else {
                    StatusCode::CREATED
                };
                let _ = sender.lock().unwrap().send((device, headers, body));
                status
            }
            let (sender, received) = mpsc::unbounded_channel();
            let router = axum::Router::new()
                .route("/push/{device}", axum::routing::post(receive))
                .with_state(Arc::new(Mutex::new(sender)));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            tokio::spawn(async move { axum::serve(listener, router).await });
            Self { url, received }
        }

        async fn next(&mut self) -> (String, HeaderMap, Bytes) {
            timeout(SOON, self.received.recv())
                .await
                .expect("no push request arrived")
                .unwrap()
        }
    }

    /// A browser's side of a subscription: its keys, to decrypt messages.
    struct Device {
        secret: SecretKey,
        auth: [u8; 16],
    }

    impl Device {
        fn new(seed: u8) -> Self {
            Self {
                secret: SecretKey::from_slice(&[seed; 32]).unwrap(),
                auth: [seed.wrapping_add(1); 16],
            }
        }

        fn subscription(&self, endpoint: String) -> Subscription {
            let public = self.secret.public_key().to_encoded_point(false);
            Subscription {
                endpoint,
                keys: SubscriptionKeys {
                    p256dh: Base64UrlUnpadded::encode_string(public.as_bytes()),
                    auth: Base64UrlUnpadded::encode_string(&self.auth),
                },
            }
        }

        fn decrypt(&self, body: &Bytes) -> Value {
            let auth = Auth::from(self.auth);
            let plain = web_push_native::decrypt(body.to_vec(), &self.secret, &auth).unwrap();
            serde_json::from_slice(&plain).unwrap()
        }
    }

    fn request(id: u64) -> Request {
        Request {
            id: RequestId(id),
            call: Call {
                agent: Some("inbox-triage".into()),
                server: Some("gmail".into()),
                question: None,
                action: Action::CallTool {
                    name: "send_email".into(),
                    arguments: json!({"to": "billing@example.com"}),
                    input_responses: None,
                    request_state: None,
                },
                correlation: Some(Correlation {
                    session: None,
                    started: "t1".into(),
                }),
            },
            status: crate::queue::Status::Pending,
            created: std::time::SystemTime::now(),
            finished: None,
            result: None,
            rule: None,
        }
    }

    #[test]
    fn a_message_names_the_agent_and_the_tool_only() {
        let message = Message::for_request(&request(7));
        let expected = Message {
            title: "inbox-triage wants to use send_email on gmail".into(),
            body: "Tap to approve or deny.".into(),
            url: "/requests/7".into(),
            tag: "request-7".into(),
        };
        assert_eq!(message, expected);
    }

    #[test]
    fn a_message_request_names_the_method_and_never_the_params() {
        let mut request = request(8);
        request.call.server = None;
        request.call.action = Action::Message {
            id: None,
            part: None,
            session: None,
            method: "tasks/update".into(),
            params: Some(r#"{"inputResponses":{"password":"hunter2"}}"#.into()),
            extras: vec![],
            params_size: None,
            id_size: None,
            extras_omitted: 0,
        };
        let message = Message::for_request(&request);
        assert_eq!(message.title, "inbox-triage wants to send tasks/update");
        assert!(!format!("{message:?}").contains("hunter2"));
    }

    #[test]
    fn every_kind_of_request_has_text_that_names_what_it_does() {
        let text = |action: Action| {
            let mut request = request(9);
            request.call.server = None;
            request.call.action = action;
            Message::for_request(&request).title
        };
        let retry = || {
            (
                Some(r#"{"q":"hunter2"}"#.to_owned()),
                Some("state-abc".to_owned()),
            )
        };
        let (input_responses, request_state) = retry();
        assert_eq!(
            text(Action::CallTool {
                name: "send_email".into(),
                arguments: json!({"to": "hunter2"}),
                input_responses: input_responses.clone(),
                request_state: request_state.clone(),
            }),
            "inbox-triage wants to use send_email"
        );
        assert_eq!(
            text(Action::ReadResource {
                uri: "mail://search?q=hunter2".into(),
                input_responses: input_responses.clone(),
                request_state: request_state.clone(),
            }),
            "inbox-triage wants to read a resource"
        );
        assert_eq!(
            text(Action::GetPrompt {
                name: "summarize".into(),
                arguments: json!({"topic": "hunter2"}),
                input_responses,
                request_state,
            }),
            "inbox-triage wants to get the prompt summarize"
        );

        let message = |method: &str| Action::Message {
            method: method.into(),
            params: Some(r#"{"x":"hunter2"}"#.into()),
            extras: vec![],
            id: None,
            part: None,
            session: None,
            params_size: None,
            id_size: None,
            extras_omitted: 0,
        };
        let titles = [
            ("tasks/update", "send tasks/update"),
            (":stream", "open a stream of messages"),
            (":close-session", "close its session"),
            (":reply", "answer the tool server"),
            (":repeat-initialize", "start its session again"),
        ];
        for (method, what) in titles {
            assert_eq!(
                text(message(method)),
                format!("inbox-triage wants to {what}")
            );
        }
    }

    #[test]
    fn push_text_says_when_a_message_has_extras_but_never_shows_them() {
        let extra = |place, name: &str| Extra {
            place,
            name: name.into(),
            value: "hunter2".into(),
            full_size: None,
        };
        let title = |extras: Vec<Extra>| {
            let mut request = request(9);
            request.call.server = None;
            request.call.action = Action::Message {
                method: "tools/list".into(),
                params: None,
                extras,
                id: None,
                part: None,
                session: None,
                params_size: None,
                id_size: None,
                extras_omitted: 0,
            };
            Message::for_request(&request).title
        };
        let header = || extra(Place::Header, "x-secret-name");
        let meta = || extra(Place::Meta, "secret-key");
        assert_eq!(
            title(vec![header()]),
            "inbox-triage wants to send tools/list with unknown headers"
        );
        assert_eq!(
            title(vec![meta()]),
            "inbox-triage wants to send tools/list with unknown _meta"
        );
        assert_eq!(
            title(vec![header(), meta()]),
            "inbox-triage wants to send tools/list with unknown headers and _meta"
        );
        let both = title(vec![header(), meta()]);
        assert!(
            !both.contains("hunter2") && !both.contains("secret"),
            "{both}"
        );
    }

    #[test]
    fn a_long_name_is_shortened() {
        let mut request = request(9);
        request.call.action = Action::GetPrompt {
            name: "n".repeat(500),
            arguments: Value::Null,
            input_responses: None,
            request_state: None,
        };
        let title = Message::for_request(&request).title;
        assert!(title.chars().count() < 120, "{title}");
    }

    #[tokio::test]
    async fn the_key_is_created_once_and_kept() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_memory().await.unwrap();
        let first = Push::new(dir.path(), CONTACT.into(), store.clone()).unwrap();
        let second = Push::new(dir.path(), CONTACT.into(), store).unwrap();
        assert_eq!(first.public_key(), second.public_key());
        assert_eq!(decode(first.public_key()).unwrap().len(), 65);

        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir.path().join(KEY_FILE))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[tokio::test]
    async fn the_contact_must_be_a_url() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_memory().await.unwrap();
        assert!(Push::new(dir.path(), "owner@example.com".into(), store).is_err());
    }

    #[test]
    fn subscriptions_are_checked() {
        let device = Device::new(3);
        assert_eq!(
            check(&device.subscription("https://push.example/a".into())),
            Ok(())
        );
        assert_eq!(
            check(&device.subscription("http://127.0.0.1:9/a".into())),
            Ok(())
        );
        let plain_http = check(&device.subscription("http://push.example/a".into()));
        assert_eq!(plain_http, Err("the endpoint must be an https URL".into()));

        let mut short_auth = device.subscription("https://push.example/a".into());
        short_auth.keys.auth = Base64UrlUnpadded::encode_string(&[1; 8]);
        assert!(check(&short_auth).unwrap_err().contains("16 bytes"));
        let mut bad_key = device.subscription("https://push.example/a".into());
        bad_key.keys.p256dh = "not base64!".into();
        assert!(check(&bad_key).is_err());
    }

    #[tokio::test]
    async fn each_device_gets_an_encrypted_urgent_notification() {
        let mut service = FakePushService::start().await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_memory().await.unwrap();
        let (phone, laptop) = (Device::new(5), Device::new(6));
        let phone_url = format!("{}/push/phone", service.url);
        store
            .add_subscription(&phone.subscription(phone_url))
            .await
            .unwrap();
        let laptop_url = format!("{}/push/laptop", service.url);
        store
            .add_subscription(&laptop.subscription(laptop_url))
            .await
            .unwrap();
        let push = Push::new(dir.path(), CONTACT.into(), store).unwrap();

        let message = Message::for_request(&request(9));
        assert_eq!(push.send_to_all(&message).await.unwrap(), 2);

        let mut devices = Vec::new();
        for _ in 0..2 {
            let (device, headers, body) = service.next().await;
            assert_eq!(headers["urgency"], "high");
            assert_eq!(headers["ttl"], "43200");
            assert_eq!(headers["content-encoding"], "aes128gcm");
            let authorization = headers["authorization"].to_str().unwrap();
            assert!(authorization.starts_with("vapid t="), "{authorization}");
            assert!(authorization.ends_with(&format!("k={}", push.public_key())));
            let key = if device == "phone" { &phone } else { &laptop };
            let payload = key.decrypt(&body);
            assert_eq!(
                payload["title"],
                "inbox-triage wants to use send_email on gmail"
            );
            assert_eq!(payload["url"], "/requests/9");
            devices.push(device);
        }
        devices.sort();
        assert_eq!(devices, ["laptop", "phone"]);
    }

    #[tokio::test]
    async fn a_device_that_unsubscribed_is_removed() {
        let mut service = FakePushService::start().await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_memory().await.unwrap();
        let gone = Device::new(7).subscription(format!("{}/push/gone", service.url));
        store.add_subscription(&gone).await.unwrap();
        let push = Push::new(dir.path(), CONTACT.into(), store.clone()).unwrap();

        let sent = push.send_to_all(&Message::for_request(&request(1))).await;
        assert_eq!(sent.unwrap(), 0);
        service.next().await;
        assert!(store.subscriptions().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_request_that_a_rule_decided_sends_no_notification() {
        let mut service = FakePushService::start().await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_memory().await.unwrap();
        let phone = Device::new(8);
        let url = format!("{}/push/phone", service.url);
        store
            .add_subscription(&phone.subscription(url))
            .await
            .unwrap();
        let push = Push::new(dir.path(), CONTACT.into(), store.clone()).unwrap();
        let queue = store.start_queue(Duration::from_secs(3600)).await.unwrap();
        tokio::spawn(push.notify_new_requests(queue.clone()));

        let denied = Decision::Deny {
            reason: String::new(),
        };
        queue.record_decided(request(0).call, denied, "built-in.\"*\" = \"deny\"");
        let call = request(0).call;
        tokio::spawn(async move { queue.ask(call).await });

        // The only notification is for the second request, the held one.
        let (_, _, body) = service.next().await;
        assert_eq!(phone.decrypt(&body)["tag"], "request-2");
    }

    #[tokio::test]
    async fn a_new_request_sends_a_notification() {
        let mut service = FakePushService::start().await;
        let dir = tempfile::tempdir().unwrap();
        let store = Store::in_memory().await.unwrap();
        let phone = Device::new(8);
        let url = format!("{}/push/phone", service.url);
        store
            .add_subscription(&phone.subscription(url))
            .await
            .unwrap();
        let push = Push::new(dir.path(), CONTACT.into(), store.clone()).unwrap();
        let queue = store.start_queue(Duration::from_secs(3600)).await.unwrap();
        tokio::spawn(push.notify_new_requests(queue.clone()));

        let call = request(0).call;
        tokio::spawn(async move { queue.ask(call).await });

        let (_, _, body) = service.next().await;
        let payload = phone.decrypt(&body);
        assert_eq!(payload["tag"], "request-1");
        assert_eq!(payload["url"], "/requests/1");
    }
}
