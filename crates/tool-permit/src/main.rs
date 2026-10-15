use std::net::SocketAddr;
use std::time::Duration;

use anyhow::Context;
use clap::Parser;
use tokio::net::TcpListener;
use tool_permit::{hook, queue::Queue};
use tracing::info;
use tracing_subscriber::EnvFilter;

/// Human approval for AI agents' tool calls.
#[derive(Parser)]
#[command(version)]
struct Args {
    /// The address for the agentgateway ExtMcp hook (gRPC).
    #[arg(long, env = "TOOL_PERMIT_HOOK_ADDR", default_value = "127.0.0.1:7301")]
    hook_addr: SocketAddr,

    /// How long a call waits for a decision. After this time, tool-permit
    /// denies the call. Examples: 12h, 30m.
    #[arg(long, env = "TOOL_PERMIT_MAX_WAIT", default_value = "12h", value_parser = humantime::parse_duration)]
    max_wait: Duration,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let args = Args::parse();

    let queue = Queue::new(args.max_wait);
    let listener = TcpListener::bind(args.hook_addr)
        .await
        .with_context(|| format!("cannot bind the hook address {}", args.hook_addr))?;
    info!(
        addr = %listener.local_addr()?,
        max_wait = %humantime::format_duration(args.max_wait),
        "the hook is ready"
    );

    // On Ctrl-C, stop at once. A graceful shutdown would wait for held calls,
    // for up to the maximum wait. agentgateway refuses the dropped calls,
    // because its processor fails closed.
    tokio::select! {
        served = hook::serve(listener, queue) => served?,
        _ = tokio::signal::ctrl_c() => info!("stopped by Ctrl-C"),
    }
    Ok(())
}
