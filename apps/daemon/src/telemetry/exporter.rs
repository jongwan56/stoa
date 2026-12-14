//! OTLP configuration shared by the Daemon and its Agent Hosts.
use std::{collections::HashMap, path::Path, sync::Arc};

use opentelemetry::KeyValue;
use stoa_domain::DaemonId;
use stoa_telemetry::{Settings, Telemetry};

use super::agent_host_slot;
use crate::config::{DaemonConfig, Paths, read_credential};

/// Starts the `stoa-daemon` exporter of an installed or development Daemon.
pub fn start_daemon(config: &DaemonConfig, credential: &str) -> Option<Arc<Telemetry>> {
    start("stoa-daemon", config, credential, Vec::new())
}

/// Starts the `stoa-agent-host` exporter of an Agent Host, with the configuration and credential
/// of the Daemon whose Hosts share `state_dir`: the development root a development Daemon hands
/// its Hosts in `STOA_DAEMON_ROOT`, the user's installation otherwise. A Host of another state
/// directory or Daemon, or one before installation, exports nothing.
pub fn start_agent_host(
    state_dir: &Path,
    endpoint_dir: Option<&Path>,
    daemon_id: DaemonId,
    generation: u16,
) -> Option<Arc<Telemetry>> {
    let paths = match crate::env::daemon_root() {
        Some(root) => Paths::from_root(root).ok()?,
        None => Paths::discover().ok()?,
    };
    if !same_directory(&paths.state_dir, state_dir) {
        return None;
    }
    let config = DaemonConfig::load(&paths.config_file).ok()?;
    if config.daemon_id != daemon_id {
        return None;
    }
    let credential = read_credential(&paths.credential_file).ok()?;
    let mut attributes = vec![KeyValue::new(
        "stoa.agent_host.generation",
        i64::from(generation),
    )];
    if let Some(slot) = agent_host_slot(endpoint_dir) {
        attributes.push(KeyValue::new("stoa.agent_host.slot", slot));
    }
    start("stoa-agent-host", &config, &credential, attributes)
}

fn same_directory(left: &Path, right: &Path) -> bool {
    left == right
        || matches!(
            (left.canonicalize(), right.canonicalize()),
            (Ok(left), Ok(right)) if left == right
        )
}

fn start(
    service_name: &'static str,
    config: &DaemonConfig,
    credential: &str,
    mut attributes: Vec<KeyValue>,
) -> Option<Arc<Telemetry>> {
    let endpoint = config
        .server_url
        .join(&format!("api/daemons/{}/otlp", config.daemon_id))
        .ok()?;
    attributes.push(KeyValue::new(
        "stoa.daemon.id",
        config.daemon_id.to_string(),
    ));
    Telemetry::start(Settings {
        service_name,
        service_version: crate::DAEMON_VERSION.into(),
        commit: option_env!("STOA_BUILD_COMMIT").map(str::to_owned),
        environment: Settings::build_environment(),
        endpoint: endpoint.into(),
        headers: HashMap::from([
            ("Authorization".into(), format!("Bearer {credential}")),
            ("X-Stoa-Telemetry".into(), "1".into()),
        ]),
        attributes,
    })
    .ok()
    .map(Arc::new)
}
