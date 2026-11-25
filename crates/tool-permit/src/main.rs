use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, bail};
use clap::{Parser, Subcommand};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tool_permit::auth::OwnerToken;
use tool_permit::gateway_config::Watch;
use tool_permit::policy::Policy;
use tool_permit::push::Push;
use tool_permit::store::Store;
use tool_permit::{api, gateway_config, hook};
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

/// Human approval for AI agents' tool calls. Without a command, runs the
/// service.
#[derive(Parser)]
#[command(version)]
struct Args {
    #[command(subcommand)]
    command: Option<Command>,

    /// The address for the agentgateway ExtMcp hook (gRPC).
    #[arg(long, env = "TOOL_PERMIT_HOOK_ADDR", default_value = "127.0.0.1:7301")]
    hook_addr: SocketAddr,

    /// The address for the approval app and its HTTP API.
    #[arg(long, env = "TOOL_PERMIT_HTTP_ADDR", default_value = "127.0.0.1:7300")]
    http_addr: SocketAddr,

    /// How long a call waits for a decision. After this time, tool-permit
    /// denies the call. Examples: 12h, 30m.
    #[arg(long, env = "TOOL_PERMIT_MAX_WAIT", default_value = "12h", value_parser = humantime::parse_duration)]
    max_wait: Duration,

    /// The token that the owner signs in with. Use at least 16 random
    /// characters, for example from `openssl rand -hex 32`.
    #[arg(
        long,
        env = "TOOL_PERMIT_OWNER_TOKEN",
        hide_env_values = true,
        conflicts_with = "owner_token_file"
    )]
    owner_token: Option<String>,

    /// A file that contains the owner token, for example a Docker secret.
    #[arg(long, env = "TOOL_PERMIT_OWNER_TOKEN_FILE")]
    owner_token_file: Option<PathBuf>,

    /// The folder for the request history (tool-permit.db) and the key for
    /// push notifications.
    #[arg(long, env = "TOOL_PERMIT_DATA_DIR", default_value = "data")]
    data_dir: PathBuf,

    /// How push services can contact the operator of this server: a mailto:
    /// or https: URL. It goes in each push notification request.
    #[arg(
        long,
        env = "TOOL_PERMIT_PUSH_CONTACT",
        default_value = "https://github.com/shivanker/tool-permit"
    )]
    push_contact: String,

    /// A TOML file with the method policy: which kinds of MCP messages
    /// tool-permit allows, holds for approval, or denies. Without it, the
    /// built-in rules apply. If the file cannot be read, tool-permit does not
    /// start.
    #[arg(long, env = "TOOL_PERMIT_POLICY_FILE")]
    policy_file: Option<PathBuf>,

    /// The agentgateway config file of this deployment. tool-permit checks
    /// it against the config that it ships with, before each message. While
    /// the file fails the check, tool-permit refuses every message, and the
    /// approval app says why. Without this option, nothing checks that the
    /// gateway sends every message to tool-permit.
    #[arg(long, env = "TOOL_PERMIT_GATEWAY_CONFIG")]
    gateway_config: Option<PathBuf>,
}

#[derive(Subcommand)]
enum Command {
    /// Print a one-time code to sign in to the approval app on another
    /// device, such as a phone. Asks the tool-permit that runs at
    /// --http-addr, with the owner token.
    SignInCode,
    /// Check an agentgateway config file against the config that ships with
    /// this tool-permit: that every MCP request goes to the gate and the
    /// hook, and fails closed. Prints what is wrong, and fails if anything
    /// is.
    CheckConfig {
        /// The file to check, or `-` for standard input. Without it, the
        /// file of --gateway-config.
        file: Option<PathBuf>,
    },
}

impl Args {
    fn owner_token(&self) -> anyhow::Result<OwnerToken> {
        Ok(OwnerToken::new(&self.owner_token_text()?)?)
    }

    fn owner_token_text(&self) -> anyhow::Result<String> {
        let token = match (&self.owner_token, &self.owner_token_file) {
            (Some(token), _) => token.clone(),
            (None, Some(path)) => std::fs::read_to_string(path)
                .with_context(|| format!("cannot read the owner token from {}", path.display()))?,
            (None, None) => bail!(
                "no owner token: set TOOL_PERMIT_OWNER_TOKEN or TOOL_PERMIT_OWNER_TOKEN_FILE \
                 (for example to the output of `openssl rand -hex 32`)"
            ),
        };
        Ok(token.trim().to_owned())
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let args = Args::parse();
    match &args.command {
        Some(Command::SignInCode) => return print_sign_in_code(&args).await,
        Some(Command::CheckConfig { file }) => return check_config(&args, file.as_deref()),
        None => {}
    }
    let owner = args.owner_token()?;
    let policy = match &args.policy_file {
        Some(path) => Policy::load(path)?,
        None => Policy::built_in(),
    };

    std::fs::create_dir_all(&args.data_dir)
        .with_context(|| format!("cannot create the data folder {}", args.data_dir.display()))?;
    let store = Store::open(&args.data_dir.join("tool-permit.db")).await?;
    let queue = store.start_queue(args.max_wait).await?;
    let push = Push::new(&args.data_dir, args.push_contact.clone(), store.clone())?;
    tokio::spawn(push.clone().notify_new_requests(queue.clone()));
    let hook_listener = bind(args.hook_addr, "hook").await?;
    let http_listener = bind(args.http_addr, "HTTP").await?;
    // A gateway config that fails its check does not stop tool-permit: the
    // gate and the hook refuse everything, and the app says why, until the
    // owner repairs the file.
    let gateway_config = args
        .gateway_config
        .as_ref()
        .map(|path| Watch::new(path, args.max_wait));
    match &gateway_config {
        Some(watch) => drop(watch.problems()), // Logs the result.
        None => warn!(
            "the gateway config is not checked: set TOOL_PERMIT_GATEWAY_CONFIG to its path, so \
             that tool-permit refuses everything when the gateway does not send it every message"
        ),
    }
    info!(
        hook = %hook_listener.local_addr()?,
        http = %http_listener.local_addr()?,
        max_wait = %humantime::format_duration(args.max_wait),
        policy_file = ?args.policy_file,
        policy_rules = policy.rule_count(),
        gateway_config = ?args.gateway_config,
        "tool-permit is ready"
    );

    // On a stop signal, stop at once. A graceful shutdown would wait for held
    // calls, for up to the maximum wait. agentgateway refuses the dropped
    // calls, because its processor fails closed.
    tokio::select! {
        served = hook::serve(hook_listener, queue.clone(), Arc::new(policy), gateway_config.clone()) => served?,
        served = api::serve(http_listener, api::router(queue, store, push, owner, gateway_config)) => served?,
        signal = stop_signal() => info!("stopped by {}", signal?),
    }
    Ok(())
}

async fn print_sign_in_code(args: &Args) -> anyhow::Result<()> {
    let mut addr = args.http_addr;
    if addr.ip().is_unspecified() {
        addr.set_ip(Ipv4Addr::LOCALHOST.into());
    }
    let response = reqwest::Client::new()
        .post(format!("http://{addr}/api/sign-in-codes"))
        .bearer_auth(args.owner_token_text()?)
        .json(&json!({}))
        .send()
        .await
        .with_context(|| format!("cannot reach tool-permit at {addr}"))?;
    if !response.status().is_success() {
        bail!("tool-permit at {addr} answered {}", response.status());
    }
    let created: Value = response.json().await?;
    let minutes = created["expires_in_seconds"].as_u64().unwrap_or(0) / 60;
    println!(
        "Sign-in code: {} (it works once, for {minutes} minutes)",
        created["code"].as_str().unwrap_or("?")
    );
    Ok(())
}

/// Checks a gateway config file, and prints the result.
fn check_config(args: &Args, file: Option<&Path>) -> anyhow::Result<()> {
    let Some(file) = file.or(args.gateway_config.as_deref()) else {
        bail!("no file to check: name one, or set TOOL_PERMIT_GATEWAY_CONFIG");
    };
    let (name, text) = if file == Path::new("-") {
        let text = std::io::read_to_string(std::io::stdin());
        (
            "standard input".to_owned(),
            text.context("cannot read standard input")?,
        )
    } else {
        let text = std::fs::read_to_string(file)
            .with_context(|| format!("cannot read {}", file.display()))?;
        (file.display().to_string(), text)
    };
    let problems = gateway_config::problems(&text, args.max_wait);
    if problems.is_empty() {
        println!(
            "{name}: OK. It sends every MCP request to the gate and the hook, as the shipped \
             config does."
        );
        return Ok(());
    }
    println!("{name}: {} problem(s)", problems.len());
    for problem in &problems {
        println!("- {problem}");
    }
    println!(
        "Compare `mcp.policies` with deploy/agentgateway/config.yaml. A tool-permit that \
         watches this file refuses every message."
    );
    bail!("the gateway config fails the check")
}

async fn bind(addr: SocketAddr, name: &str) -> anyhow::Result<TcpListener> {
    TcpListener::bind(addr)
        .await
        .with_context(|| format!("cannot bind the {name} address {addr}"))
}

/// Waits for Ctrl-C or SIGTERM. `docker stop` sends SIGTERM, and a process
/// with PID 1 ignores SIGTERM unless it handles the signal.
async fn stop_signal() -> std::io::Result<&'static str> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut terminate = signal(SignalKind::terminate())?;
    tokio::select! {
        result = tokio::signal::ctrl_c() => result.map(|()| "Ctrl-C"),
        _ = terminate.recv() => Ok("SIGTERM"),
    }
}
