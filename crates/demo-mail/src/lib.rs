//! A demo mailbox: an MCP server with fake email, for trying tool-permit.
//!
//! Nothing here is real. `send_email` and `delete_email` change nothing;
//! they only report what a real mail server would do. The tool descriptions
//! say so, so that an agent does not mistake the demo for a real mailbox.

use std::sync::{Arc, Mutex};

use rmcp::handler::server::wrapper::Parameters;
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use rmcp::{ServerHandler, tool, tool_handler, tool_router};
use schemars::JsonSchema;
use serde::Deserialize;
use tokio::net::TcpListener;
use tracing::info;

/// The names of the tools that ran, in order. Tests use it to prove that a
/// call did not run.
pub type Executed = Arc<Mutex<Vec<String>>>;

struct Email {
    id: &'static str,
    from: &'static str,
    subject: &'static str,
    body: &'static str,
}

const MAILBOX: &[Email] = &[
    Email {
        id: "101",
        from: "billing@acme-vendor.example",
        subject: "Invoice 4471",
        body: "Hello,\n\nInvoice 4471 for September is attached. Please note our updated bank details for future payments.\n\nAcme Vendor Billing",
    },
    Email {
        id: "102",
        from: "accounts@example.com",
        subject: "Re: Invoice 4471 query",
        body: "Hi,\n\nWe checked invoice 4471 and the amount is correct.\n\nAccounts",
    },
    Email {
        id: "103",
        from: "sam@example.com",
        subject: "Lunch on Thursday?",
        body: "Are you free for lunch on Thursday? The new place on the corner.\n\nSam",
    },
];

#[derive(Clone, Default)]
pub struct DemoMail {
    executed: Executed,
}

impl DemoMail {
    pub fn new(executed: Executed) -> Self {
        Self { executed }
    }

    fn ran(&self, tool: &str) {
        info!(tool, "a demo tool ran");
        self.executed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(tool.to_owned());
    }
}

#[derive(Deserialize, JsonSchema)]
pub struct SearchArgs {
    /// Words to find in the sender, subject or body.
    pub query: String,
}

#[derive(Deserialize, JsonSchema)]
pub struct EmailId {
    /// The ID of an email, for example "101".
    pub id: String,
}

#[derive(Deserialize, JsonSchema)]
pub struct SendArgs {
    pub to: String,
    pub subject: String,
    pub body: String,
}

#[tool_router]
impl DemoMail {
    #[tool(
        description = "Search the demo mailbox (fake email for trying tool-permit).",
        annotations(read_only_hint = true)
    )]
    async fn search_emails(&self, Parameters(args): Parameters<SearchArgs>) -> String {
        self.ran("search_emails");
        let query = args.query.to_lowercase();
        let found: Vec<String> = MAILBOX
            .iter()
            .filter(|email| {
                [email.from, email.subject, email.body]
                    .iter()
                    .any(|field| field.to_lowercase().contains(&query))
            })
            .map(|email| format!("[#{} {:?} from {}]", email.id, email.subject, email.from))
            .collect();
        format!(
            "{} results for {:?}: {}",
            found.len(),
            args.query,
            found.join(" ")
        )
    }

    #[tool(
        description = "Read one email from the demo mailbox (fake email for trying tool-permit).",
        annotations(read_only_hint = true)
    )]
    async fn read_email(&self, Parameters(args): Parameters<EmailId>) -> String {
        self.ran("read_email");
        match MAILBOX.iter().find(|email| email.id == args.id) {
            Some(email) => format!(
                "From: {}\nSubject: {}\n\n{}",
                email.from, email.subject, email.body
            ),
            None => format!("No email with ID {:?}.", args.id),
        }
    }

    #[tool(
        description = "Pretend to send an email. This is a demo mailbox: nothing is sent.",
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            open_world_hint = true
        )
    )]
    async fn send_email(&self, Parameters(args): Parameters<SendArgs>) -> String {
        self.ran("send_email");
        format!(
            "Sent {:?} to {} ({} characters). This is a demo mailbox, so no email left it.",
            args.subject,
            args.to,
            args.body.chars().count()
        )
    }

    #[tool(
        description = "Pretend to delete an email. This is a demo mailbox: nothing is deleted.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn delete_email(&self, Parameters(args): Parameters<EmailId>) -> String {
        self.ran("delete_email");
        format!(
            "Deleted {}. This is a demo mailbox, so nothing changed.",
            args.id
        )
    }
}

#[tool_handler(
    name = "demo-mail",
    version = "0.1.0",
    instructions = "A demo mailbox with fake email, for trying tool-permit. Nothing is real: send_email sends nothing."
)]
impl ServerHandler for DemoMail {}

/// Serves the demo mailbox over streamable HTTP at `/mcp`.
///
/// To stop DNS rebinding attacks, the server accepts only requests whose
/// `Host` is localhost or one of `extra_hosts`. A gateway in another
/// container uses the container name, for example `demo-mail`.
pub async fn serve(
    listener: TcpListener,
    executed: Executed,
    extra_hosts: &[String],
) -> std::io::Result<()> {
    let hosts = ["localhost", "127.0.0.1", "::1"]
        .into_iter()
        .map(String::from)
        .chain(extra_hosts.iter().cloned());
    let service = StreamableHttpService::new(
        move || Ok(DemoMail::new(executed.clone())),
        LocalSessionManager::default().into(),
        StreamableHttpServerConfig::default().with_allowed_hosts(hosts),
    );
    let router = axum::Router::new().nest_service("/mcp", service);
    axum::serve(listener, router).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn search_finds_emails_in_any_case() {
        let mail = DemoMail::default();
        let query = SearchArgs {
            query: "INVOICE".into(),
        };
        let found = mail.search_emails(Parameters(query)).await;
        assert!(found.starts_with("2 results for \"INVOICE\""), "{found}");
        assert!(found.contains("#101") && found.contains("#102"), "{found}");
    }

    #[tokio::test]
    async fn read_shows_the_email_or_says_that_it_is_missing() {
        let mail = DemoMail::default();
        let email = mail
            .read_email(Parameters(EmailId { id: "103".into() }))
            .await;
        assert!(email.starts_with("From: sam@example.com"), "{email}");
        let missing = mail
            .read_email(Parameters(EmailId { id: "9".into() }))
            .await;
        assert_eq!(missing, "No email with ID \"9\".");
    }

    #[tokio::test]
    async fn sending_is_recorded_and_says_that_nothing_was_sent() {
        let executed = Executed::default();
        let mail = DemoMail::new(executed.clone());
        let args = SendArgs {
            to: "sam@example.com".into(),
            subject: "Lunch".into(),
            body: "Yes!".into(),
        };
        let sent = mail.send_email(Parameters(args)).await;
        assert!(
            sent.starts_with("Sent \"Lunch\" to sam@example.com"),
            "{sent}"
        );
        assert!(sent.contains("no email left it"), "{sent}");
        assert_eq!(*executed.lock().unwrap(), ["send_email"]);
    }
}
