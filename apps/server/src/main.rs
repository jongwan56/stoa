use std::{collections::HashMap, time::Duration};

use clap::{Parser, Subcommand};
use stoa_server::{
    config::{OtlpCollector, ServeConfig},
    db,
    error::{AppError, AppResult},
    versions::server_build,
};
use stoa_telemetry::{Settings, Telemetry, process::SelectedProcess};
use tracing_subscriber::{Layer, layer::SubscriberExt, util::SubscriberInitExt};

#[derive(Debug, Parser)]
#[command(name = "stoa-server", version, about = "Stoa central service")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    Serve(Box<ServeConfig>),
    Healthcheck {
        #[arg(long, default_value = "127.0.0.1:8080")]
        address: String,
    },
    /// The Servers this one relays Push for (`STOA_PUSH_RELAY_SERVICE`).
    PushRelay {
        #[arg(
            long,
            env = "STOA_DATABASE_URL",
            hide_env_values = true,
            default_value = "sqlite:///var/lib/stoa/stoa.db"
        )]
        database_url: String,
        #[command(subcommand)]
        action: RelayAction,
    },
}

#[derive(Debug, Subcommand)]
enum RelayAction {
    /// Lists the registered Servers and whether each is blocked.
    List,
    /// Stops relaying for a Server and keeps it from registering again.
    Block { origin: String },
    /// Lets a blocked Server send and register again.
    Unblock { origin: String },
}

fn main() {
    let cli = Cli::parse();
    // The exporters' blocking HTTP clients must be built and shut down outside the async runtime.
    let collector = match &cli.command {
        Command::Serve(config) => config.otlp(),
        Command::Healthcheck { .. } | Command::PushRelay { .. } => Ok(None),
    };
    let telemetry = match &collector {
        Ok(Some(collector)) => Some(start_telemetry(collector)),
        _ => None,
    };
    let exporting = telemetry.as_ref().and_then(|started| started.as_ref().ok());
    let stdout = tracing_subscriber::fmt::layer().with_filter(
        tracing_subscriber::EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| "stoa_server=info,tower_http=info".into()),
    );
    tracing_subscriber::registry()
        .with(stdout)
        .with(exporting.map(|telemetry| telemetry.layer()))
        .init();
    if let Some(Err(error)) = &telemetry {
        tracing::error!(%error, "OpenTelemetry export unavailable");
    }
    if exporting.is_some() {
        let server = std::process::id();
        stoa_telemetry::process::observe(Box::new(move |_| server_processes(server)));
    }
    let result = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| AppError::internal(format!("runtime: {error}")))
        .and_then(|runtime| runtime.block_on(run(cli)));
    if let Some(telemetry) = exporting {
        telemetry.shutdown();
    }
    if let Err(error) = result {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn server_processes(pid: u32) -> Vec<SelectedProcess> {
    vec![SelectedProcess::stoa(
        pid,
        vec![opentelemetry::KeyValue::new("stoa.process.role", "server")],
    )]
}

fn start_telemetry(
    collector: &OtlpCollector,
) -> Result<Telemetry, Box<dyn std::error::Error + Send + Sync>> {
    let build = server_build();
    Telemetry::start(Settings {
        service_name: "stoa-server",
        service_version: build.version,
        commit: build.commit,
        environment: Settings::build_environment(),
        endpoint: collector.endpoint.clone(),
        headers: collector
            .authorization
            .iter()
            .map(|value| ("Authorization".to_owned(), value.clone()))
            .collect::<HashMap<_, _>>(),
        attributes: Vec::new(),
    })
}

async fn run(cli: Cli) -> AppResult<()> {
    match cli.command {
        Command::Serve(config) => serve(*config).await,
        Command::Healthcheck { address } => healthcheck(&address).await,
        Command::PushRelay {
            database_url,
            action,
        } => push_relay(&database_url, action).await,
    }
}

async fn push_relay(database_url: &str, action: RelayAction) -> AppResult<()> {
    let pool = db::open_current(database_url).await?;
    match action {
        RelayAction::List => {
            for client in stoa_server::push_relay::clients(&pool).await? {
                let blocked = client
                    .blocked_at
                    .map_or(String::new(), |at| format!("\tblocked {at}"));
                println!(
                    "{}\tregistered {}{blocked}",
                    client.origin, client.registered_at
                );
            }
            Ok(())
        }
        RelayAction::Block { origin } => {
            stoa_server::push_relay::set_blocked(&pool, &origin, true).await
        }
        RelayAction::Unblock { origin } => {
            stoa_server::push_relay::set_blocked(&pool, &origin, false).await
        }
    }
}

/// How long requests in flight get to finish after the Server is told to stop.
const SHUTDOWN_DRAIN: Duration = Duration::from_secs(1);

async fn serve(config: ServeConfig) -> AppResult<()> {
    let config = config.validate()?;
    let listener = tokio::net::TcpListener::bind(config.listen)
        .await
        .map_err(|error| AppError::configuration(format!("bind {}: {error}", config.listen)))?;
    let pool = db::connect(&config.database_url).await?;
    let state = stoa_server::AppState::new(pool, config.clone());
    state.spawn_background_tasks();
    tracing::info!(address = %config.listen, public_url = %config.public_url, "server ready");
    // Invitation code throttling counts attempts per client address.
    let app =
        stoa_server::router(state).into_make_service_with_connect_info::<std::net::SocketAddr>();
    let (stop, stopping) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        shutdown_signal().await;
        let _ = stop.send(true);
    });
    let mut draining = stopping.clone();
    let mut leaving = stopping;
    let served = std::future::IntoFuture::into_future(
        axum::serve(listener, app).with_graceful_shutdown(async move {
            let _ = draining.wait_for(|stop| *stop).await;
        }),
    );
    tokio::select! {
        result = served => result.map_err(|error| AppError::internal(format!("serve: {error}"))),
        // The completion feed and other streams never end by themselves, so waiting for every
        // connection kept the process until the container runtime killed it 20 seconds later.
        // Requests in flight get a moment; every client reconnects to the next Server anyway.
        () = async move {
            let _ = leaving.wait_for(|stop| *stop).await;
            tokio::time::sleep(SHUTDOWN_DRAIN).await;
        } => {
            tracing::info!("server stopping with connections still open");
            Ok(())
        }
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
}

async fn healthcheck(address: &str) -> AppResult<()> {
    let mut stream = tokio::time::timeout(
        Duration::from_secs(3),
        tokio::net::TcpStream::connect(address),
    )
    .await
    .map_err(|_| AppError::internal("healthcheck connection timeout"))?
    .map_err(|error| AppError::internal(format!("healthcheck connect: {error}")))?;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    stream
        .write_all(b"GET /api/healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .await
        .map_err(|error| AppError::internal(format!("healthcheck write: {error}")))?;
    let mut response = Vec::new();
    stream
        .read_to_end(&mut response)
        .await
        .map_err(|error| AppError::internal(format!("healthcheck read: {error}")))?;
    if !response.starts_with(b"HTTP/1.1 200") {
        return Err(AppError::internal("healthcheck returned non-200"));
    }
    Ok(())
}

#[cfg(test)]
mod process_tests {
    use super::*;
    use std::ffi::OsStr;

    /// Several settings carry secrets (`STOA_PUSH_TOKEN_KEY`, `STOA_FCM_SERVICE_ACCOUNT`,
    /// `STOA_OTLP_AUTHORIZATION`), so no setting read from the environment shows its value.
    #[test]
    fn help_never_shows_environment_values() {
        fn check(command: &clap::Command, shown: &mut Vec<String>) {
            for arg in command.get_arguments() {
                if let Some(env) = arg.get_env()
                    && !arg.is_hide_env_values_set()
                {
                    shown.push(format!("{} {}", command.get_name(), env.display()));
                }
            }
            for subcommand in command.get_subcommands() {
                check(subcommand, shown);
            }
        }
        let mut shown = Vec::new();
        check(&<Cli as clap::CommandFactory>::command(), &mut shown);
        assert!(shown.is_empty(), "add `hide_env_values = true`: {shown:?}");
    }

    #[test]
    fn server_process_metrics_name_only_the_server_process() {
        let pid = std::process::id();
        let mut selected = server_processes(pid);
        assert_eq!(selected.len(), 1);
        let process = selected.pop().unwrap();
        assert_eq!(process.pid, pid);
        let attributes = process.metric_attributes(OsStr::new("stoa-server"));
        assert_eq!(
            attributes,
            [
                opentelemetry::KeyValue::new("stoa.process.role", "server"),
                opentelemetry::KeyValue::new("process.pid", i64::from(pid)),
                opentelemetry::KeyValue::new("process.executable.name", "stoa-server"),
            ]
        );
    }
}
