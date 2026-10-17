use std::net::SocketAddr;

use anyhow::Context;
use clap::Parser;
use tokio::net::TcpListener;
use tracing::info;
use tracing_subscriber::EnvFilter;

/// A demo mailbox MCP server with fake email, for trying tool-permit.
/// It serves MCP over streamable HTTP at /mcp. Nothing is real.
#[derive(Parser)]
#[command(version)]
struct Args {
    /// The address to serve on.
    #[arg(long, env = "DEMO_MAIL_ADDR", default_value = "127.0.0.1:7302")]
    addr: SocketAddr,

    /// Host names that clients may use for this server, besides localhost.
    /// Separate them with commas, for example `demo-mail`.
    #[arg(long, env = "DEMO_MAIL_ALLOWED_HOSTS", value_delimiter = ',')]
    allowed_hosts: Vec<String>,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let args = Args::parse();
    let listener = TcpListener::bind(args.addr)
        .await
        .with_context(|| format!("cannot bind {}", args.addr))?;
    info!(addr = %listener.local_addr()?, "the demo mailbox is ready at /mcp");

    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    tokio::select! {
        served = demo_mail::serve(listener, Default::default(), &args.allowed_hosts) => served?,
        _ = tokio::signal::ctrl_c() => info!("stopped by Ctrl-C"),
        _ = terminate.recv() => info!("stopped by SIGTERM"),
    }
    Ok(())
}
