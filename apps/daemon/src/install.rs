use std::{
    io::IsTerminal,
    path::{Path, PathBuf},
    time::Duration,
};

use stoa_protocol::InstallSessionPollResponse;
use url::Url;

use crate::{
    api::ServerApi,
    cli_path,
    config::{DaemonConfig, Paths},
    error::{DaemonError, DaemonResult},
    files::{atomic_write, install_current_binary},
    resources::FileDescriptorUsage,
    runtime::{read_status, unix_time},
    service, terminal_host,
};

pub async fn install(
    server_url: Url,
    config_path: Option<PathBuf>,
    relink: bool,
    setup_code: Option<String>,
) -> DaemonResult<()> {
    let paths = paths(config_path)?;
    paths.prepare()?;
    cli_path::check(&paths)?;
    let repair = paths.config_file.exists()
        && paths.credential_file.exists()
        && !relink
        && !superseded(&paths, &server_url, setup_code.as_deref()).await?;
    // Every local step that can fail runs before the Server is asked for anything, so a Host is
    // never approved that this computer then cannot run.
    prepare_local_install(&paths)?;
    if repair {
        let existing = DaemonConfig::load(&paths.config_file)?;
        service::prepare_binary_replace()?;
        service::install(&paths)?;
        wait_until_ready(&paths, existing.daemon_id, unix_time()).await?;
        println!("Daemon {} repaired and ready.", existing.daemon_id);
        return Ok(());
    }

    let existing_id = if relink {
        Some(DaemonConfig::load(&paths.config_file)?.daemon_id)
    } else {
        None
    };
    let registration = register(server_url, existing_id, SetupCode::terminal(setup_code)).await?;
    save_registration(&paths, &registration).await?;
    let config = &registration.config;
    service::prepare_binary_replace()?;
    let started_at = unix_time();
    if let Err(error) = service::install(&paths) {
        let _ = service::uninstall();
        return Err(error);
    }
    if let Err(error) = wait_until_ready(&paths, config.daemon_id, started_at).await {
        if !matches!(error, DaemonError::ReadinessPending) {
            let _ = service::uninstall();
        }
        return Err(error);
    }
    println!("Daemon {} installed and ready.", config.daemon_id);
    match &registration.pairing {
        Some(approval) => announce_pairing(&paths, &approval.pairing).await?,
        None if existing_id.is_none() => {
            println!("Run `stoa daemon pair` to invite your first device.");
        }
        None => {}
    }
    Ok(())
}

/// How long the install waits for the approving device's pairing once the Daemon is ready. The
/// device sent its hello at approval, and the Server hands it to the Daemon when it connects.
const PAIRING_WAIT: Duration = Duration::from_secs(60);

/// Waits until the Daemon has enrolled the device that approved this Host from its link.
async fn announce_pairing(
    paths: &Paths,
    pairing: &stoa_protocol::InstallPairing,
) -> DaemonResult<()> {
    let database = crate::db::connect(&paths.state_dir.join("stoa.db")).await?;
    let deadline = tokio::time::Instant::now() + PAIRING_WAIT;
    let enrolled = loop {
        let enrolled: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM e2e_devices WHERE device_id = ?)")
                .bind(pairing.device_id.to_string())
                .fetch_one(&database)
                .await?;
        if enrolled || tokio::time::Instant::now() >= deadline {
            break enrolled;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    database.close().await;
    if enrolled {
        println!("Host added; available on {}.", pairing.device_name);
    } else {
        println!(
            "Host added. It becomes available on {} once Stoa there finishes connecting to it; keep Stoa open on that device.",
            pairing.device_name
        );
    }
    Ok(())
}

/// Whether an existing install, linked to `server_url`, is to register afresh rather than be
/// repaired: only when a setup code is given and the Server refuses the saved credential, as for a
/// first Host a newer setup code superseded before its Daemon connected.
async fn superseded(
    paths: &Paths,
    server_url: &Url,
    setup_code: Option<&str>,
) -> DaemonResult<bool> {
    let existing = DaemonConfig::load(&paths.config_file)?;
    if normalized_origin(&existing.server_url) != normalized_origin(server_url) {
        return Err(DaemonError::installation(
            "this daemon is linked to another server; unlink it before changing servers",
        ));
    }
    if setup_code.is_none() {
        return Ok(false);
    }
    let credential = crate::config::read_credential(&paths.credential_file)?;
    if ServerApi::new(existing.server_url)?
        .accepts_credential(existing.daemon_id, &credential)
        .await?
    {
        return Ok(false);
    }
    eprintln!(
        "The Server no longer accepts Host {}'s saved credential; registering this Host again with the setup code.",
        existing.daemon_id
    );
    Ok(true)
}

/// Puts everything this computer needs in place: the service manager can run services, the
/// stable binary and the Host programs are there and signed, and the shell command exists. What
/// remains after it is the Server's part and replacing the running services. A running Daemon
/// keeps running meanwhile: it runs its service copy (on Windows `state/daemon-service`, which
/// `service::install` replaces), so a relink that is denied or expires leaves it as it was.
fn prepare_local_install(paths: &Paths) -> DaemonResult<()> {
    service::preflight()?;
    #[cfg(target_os = "macos")]
    prepare_signing_identity()?;
    install_current_binary(&paths.binary)?;
    if !crate::files::sign_daemon_binary(&paths.binary)? {
        eprintln!(
            "Warning: macOS has no Stoa code-signing certificate; Daemon file permissions may need approval again after its binary is replaced."
        );
    }
    install_service_programs(paths)?;
    cli_path::install(paths)
}

/// What a Mac without Stoa's code-signing identity gets instead: a new code hash for every build.
#[cfg(target_os = "macos")]
const SIGNED_AD_HOC: &str =
    "Stoa is signed ad hoc, so macOS asks again for its permissions after each update.";

/// Gives a Mac without Stoa's code-signing identity one, so that a permission given to the Host
/// bundles lasts through updates (`files::create_local_signing_identity`). Stoa signs only with
/// its own identity, never another one the keychain holds. Only an install a person runs in a
/// terminal on the Mac makes one: over SSH the login keychain cannot take it, so the install stops
/// there and says so; without a terminal it signs ad hoc.
#[cfg(target_os = "macos")]
fn prepare_signing_identity() -> DaemonResult<()> {
    if crate::files::stoa_signing_identity()?.is_some() {
        return Ok(());
    }
    if crate::env::ssh_session() {
        return Err(DaemonError::installation(
            "This Mac has no code-signing certificate Stoa can use yet, and macOS does not let an SSH session create one in the login keychain. Run `stoa daemon install` once in Terminal on this Mac; it creates the certificate, which later installs over SSH use once the keychain is unlocked.",
        ));
    }
    if !(std::io::stdin().is_terminal() && std::io::stderr().is_terminal()) {
        eprintln!(
            "Warning: this Mac has no Stoa code-signing certificate. {SIGNED_AD_HOC} Run this install in a terminal to create one."
        );
        return Ok(());
    }
    println!(
        "This Mac has no Stoa code-signing certificate, so macOS would ask again after every Stoa update for each permission you gave it.\nCreating \"Stoa Local Code Signing\" in your login keychain: a certificate that signs Stoa on this Mac only, with a private key made here that cannot be exported. macOS may ask for your login password."
    );
    let created = crate::files::create_local_signing_identity(None).and_then(|()| {
        if crate::files::stoa_signing_identity()?.is_none() {
            return Err(DaemonError::installation(
                "the new certificate cannot sign code",
            ));
        }
        Ok(())
    });
    match created {
        Ok(()) => println!(
            "Created \"Stoa Local Code Signing\". Permissions you give Stoa now last through updates."
        ),
        Err(error) => {
            eprintln!("Warning: no code-signing certificate was created: {error}. {SIGNED_AD_HOC}")
        }
    }
    Ok(())
}

/// Puts the stable binary where the services run it: on macOS the Daemon's bundle, which the
/// service then runs, and a bundle for a Terminal Host that has none, which launchd starts it from
/// the next time it loads the job, or its bundle signed again with the identity of now; elsewhere a
/// Terminal Host copy when there is none. The first Agent Host slot gets one when it has none.
fn install_service_programs(paths: &Paths) -> DaemonResult<()> {
    crate::host_upgrade::install_agent_host_if_missing(paths, &paths.binary)?;
    #[cfg(target_os = "macos")]
    {
        crate::host_bundle::install_daemon(paths, &paths.binary)?;
        if let Err(error) = crate::host_bundle::ensure_terminal_host(paths, &paths.binary, true) {
            eprintln!("Warning: could not prepare the Terminal Host's app bundle: {error}");
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        crate::files::install_host_binary_if_missing(&paths.terminal_binary)?;
    }
    Ok(())
}

pub async fn development(
    server_url: Url,
    root: PathBuf,
    setup_code: Option<String>,
) -> DaemonResult<()> {
    // It listens once the Daemon serves, as an installed Daemon does.
    let interrupted = async { crate::runtime::shutdown_signal().await };
    let setup_code = SetupCode::terminal(setup_code);
    development_session(server_url, root, setup_code, interrupted, |paths, config| {
        println!(
            "Development Daemon {} starting from {}.",
            config.daemon_id,
            paths
                .config_dir
                .parent()
                .unwrap_or(&paths.config_dir)
                .display()
        );
        println!("Set STOA_DAEMON_ROOT to this root and run `stoa daemon pair` to invite your first device.");
    })
    .await
}

/// A development Daemon whose caller tells the person what to do and stops it with `stop` alone
/// (`stoa try`), so it never acts on a signal before its caller has seen it. Its Server is the
/// caller's own, which registers Hosts without a setup code.
pub(crate) async fn development_quietly(
    server_url: Url,
    root: PathBuf,
    stop: impl Future<Output = ()> + Send + 'static,
) -> DaemonResult<()> {
    development_session(server_url, root, SetupCode::none(), stop, |_, _| {}).await
}

async fn development_session(
    server_url: Url,
    root: PathBuf,
    setup_code: SetupCode,
    stop: impl Future<Output = ()> + Send + 'static,
    announce: impl FnOnce(&Paths, &DaemonConfig),
) -> DaemonResult<()> {
    validate_development_root(&root)?;
    let paths = Paths::from_root(root)?;
    let registration = register(server_url.clone(), None, setup_code).await?;
    let config = registration.config.clone();
    let credential = registration.credential.clone();
    let result = async {
        paths.prepare()?;
        save_registration(&paths, &registration).await?;
        announce(&paths, &config);
        crate::runtime::run_development(paths, stop).await
    }
    .await;
    let revocation = match ServerApi::new(server_url) {
        Ok(api) => api.revoke_credential(config.daemon_id, &credential).await,
        Err(error) => Err(error),
    };
    if let Err(error) = revocation {
        eprintln!("Warning: development Daemon credential revocation failed: {error}");
    }
    result
}

/// Writes the config and credential and, for a Host approved from its link, the key that confirms
/// the approving device's pairing, which the Daemon looks up when that device's hello arrives.
async fn save_registration(paths: &Paths, registration: &Registration) -> DaemonResult<()> {
    atomic_write(
        &paths.config_file,
        &serde_json::to_vec_pretty(&registration.config)?,
        false,
    )?;
    atomic_write(
        &paths.credential_file,
        registration.credential.as_bytes(),
        true,
    )?;
    if let Some(approval) = &registration.pairing {
        let database = crate::db::connect(&paths.state_dir.join("stoa.db")).await?;
        let remembered = crate::e2e::keys::remember_invitation(
            &database,
            approval.pairing.invite_id,
            &crate::e2e::confirm_key(&approval.secret),
        )
        .await;
        database.close().await;
        remembered?;
    }
    Ok(())
}

fn validate_development_root(root: &Path) -> DaemonResult<()> {
    let metadata = std::fs::symlink_metadata(root).map_err(|error| {
        DaemonError::installation(format!(
            "development Daemon root must be a fresh empty directory: {error}"
        ))
    })?;
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || std::fs::read_dir(root)?.next().is_some()
    {
        return Err(DaemonError::installation(
            "development Daemon root must be a fresh empty non-symlink directory",
        ));
    }
    Ok(())
}

/// The one-time code an empty Server wants for its first Host under approval, which its operator
/// reads from the Server's log.
pub(crate) struct SetupCode {
    /// The code `--setup-code` gave.
    given: Option<String>,
    /// Asks the person for a code after the Server refused the last one (`true` when it was
    /// wrong rather than missing); `None` when nobody can be asked.
    ask: Option<Box<dyn FnMut(bool) -> DaemonResult<String> + Send>>,
}

impl SetupCode {
    /// `given`, and the person at this terminal when there is one.
    pub(crate) fn terminal(given: Option<String>) -> Self {
        let interactive = std::io::stdin().is_terminal() && std::io::stderr().is_terminal();
        Self {
            given,
            ask: interactive.then(|| Box::new(prompt_setup_code) as _),
        }
    }

    /// None, for a Server that registers Hosts without one.
    pub(crate) fn none() -> Self {
        Self {
            given: None,
            ask: None,
        }
    }
}

fn prompt_setup_code(wrong: bool) -> DaemonResult<String> {
    use std::io::Write;
    eprintln!(
        "{}",
        if wrong {
            stoa_text::text!("daemon.install.setupCodeWrong")
        } else {
            stoa_text::text!("daemon.install.setupCodeNeeded")
        }
    );
    eprint!("{}", stoa_text::text!("daemon.install.setupCodePrompt"));
    std::io::stderr().flush()?;
    let mut line = String::new();
    std::io::stdin().read_line(&mut line)?;
    Ok(line.trim().to_owned())
}

/// Starts an install session, with the setup code when the Server asks for one.
async fn begin_install(
    api: &ServerApi,
    existing_daemon_id: Option<stoa_domain::DaemonId>,
    setup_code: SetupCode,
    verifier: Option<&str>,
) -> DaemonResult<stoa_protocol::InstallSessionCreated> {
    let SetupCode { mut given, mut ask } = setup_code;
    loop {
        let wrong = match api
            .begin_install(existing_daemon_id, given.as_deref(), verifier)
            .await
        {
            Err(DaemonError::ServerResponse(error)) if error.code == "setup_code_required" => false,
            Err(DaemonError::ServerResponse(error)) if error.code == "setup_code_invalid" => true,
            started => return started,
        };
        let refused = || {
            DaemonError::installation(if wrong {
                stoa_text::text!("daemon.install.setupCodeRejected")
            } else {
                stoa_text::text!("daemon.install.setupCodeMissing")
            })
        };
        let Some(ask) = ask.as_mut() else {
            return Err(refused());
        };
        let answer = ask(wrong)?;
        if answer.is_empty() {
            return Err(refused());
        }
        given = Some(answer);
    }
}

/// What registering gave: the Host's config and credential and, for a new Host approved from its
/// link, the pairing with the approving device.
pub(crate) struct Registration {
    config: DaemonConfig,
    credential: String,
    pairing: Option<ApprovalPairing>,
}

/// The device that approved a new Host from its link, and the link's secret, which confirms that
/// device to the Daemon as an invitation's does.
struct ApprovalPairing {
    pairing: stoa_protocol::InstallPairing,
    secret: crate::e2e::Key,
}

pub(crate) async fn register(
    server_url: Url,
    existing_daemon_id: Option<stoa_domain::DaemonId>,
    setup_code: SetupCode,
) -> DaemonResult<Registration> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    let config = DaemonConfig {
        server_url: server_url.clone(),
        daemon_id: stoa_domain::DaemonId::new(),
    };
    config.validate()?;
    let api = ServerApi::new(server_url.clone())?;
    // A new Host that waits for approval is approved from a link carrying this secret, which only
    // the link's fragment holds, never the Server.
    let secret: Option<crate::e2e::Key> = existing_daemon_id.is_none().then(rand::random);
    let verifier = secret
        .as_ref()
        .map(|secret| URL_SAFE_NO_PAD.encode(Sha256::digest(crate::e2e::redeem_proof(secret))));
    let session = begin_install(&api, existing_daemon_id, setup_code, verifier.as_deref()).await?;
    let (daemon_id, credential, pairing) = match secret {
        None => {
            println!(
                "Approve this Host's relink at:\n{}",
                session.verification_url
            );
            println!("Code: {}", session.user_code);
            open_approval_page(&server_url, &session);
            wait_for_approval(&api, &session).await?
        }
        // A Server that admits new Hosts by approval leaves the session pending.
        Some(secret) => match api
            .poll_install(session.session_id, &session.polling_secret)
            .await?
        {
            InstallSessionPollResponse::Approved {
                daemon_id,
                credential,
                pairing,
                ..
            } => (daemon_id, credential, pairing),
            InstallSessionPollResponse::Pending => {
                print_approval_link(&server_url, &session, &secret)?;
                let (daemon_id, credential, pairing) = wait_for_approval(&api, &session).await?;
                // An approval from the link always pairs the approving device; a Server that
                // approves without one predates approval pairing.
                let pairing = pairing.ok_or_else(|| {
                    DaemonError::installation(
                        "The Server approved this Host without pairing the device that approved it. Update the Server, then install again.",
                    )
                })?;
                (daemon_id, credential, Some(pairing))
            }
            InstallSessionPollResponse::Denied => {
                return Err(DaemonError::installation("registration was denied"));
            }
            InstallSessionPollResponse::Expired => {
                return Err(DaemonError::installation("registration expired"));
            }
        },
    };
    Ok(Registration {
        config: DaemonConfig {
            server_url,
            daemon_id,
        },
        credential,
        pairing: pairing
            .zip(secret)
            .map(|(pairing, secret)| ApprovalPairing { pairing, secret }),
    })
}

/// Tells the person to approve this new Host from a device where they already use Stoa, with the
/// link that carries the secret and a QR code of it for a phone.
fn print_approval_link(
    server_url: &Url,
    session: &stoa_protocol::InstallSessionCreated,
    secret: &crate::e2e::Key,
) -> DaemonResult<()> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    let mut link = approval_page(server_url, &session.user_code, &session.verification_url)
        .ok_or_else(|| {
            DaemonError::installation("the Server did not answer with its approval page")
        })?;
    link.set_fragment(Some(&URL_SAFE_NO_PAD.encode(secret)));
    println!(
        "This Server adds a new Host once you approve it on a computer or phone where you already use Stoa.\nOpen this link there, and check that it shows the code {}:",
        session.user_code
    );
    println!("{link}");
    if std::io::stdout().is_terminal() {
        match invitation_qr(link.as_str()) {
            Some(qr) => println!("{qr}"),
            None => println!("The link is too long for a QR code; copy it to that device."),
        }
    }
    println!("Waiting for approval; the link works for 10 minutes.");
    Ok(())
}

/// Opens the relink's approval page in this computer's browser, which may be one that uses Stoa.
fn open_approval_page(server_url: &Url, session: &stoa_protocol::InstallSessionCreated) {
    if !should_open_browser() {
        return;
    }
    match approval_page(server_url, &session.user_code, &session.verification_url) {
        Some(page) if open::that(page.as_str()).is_ok() => {}
        Some(_) => eprintln!("Could not open a browser automatically; use the URL above."),
        None => eprintln!(
            "The URL above is not the approval page of {} for this code, so it was not opened automatically.",
            server_url.origin().ascii_serialization()
        ),
    }
}

async fn wait_for_approval(
    api: &ServerApi,
    session: &stoa_protocol::InstallSessionCreated,
) -> DaemonResult<(
    stoa_domain::DaemonId,
    String,
    Option<stoa_protocol::InstallPairing>,
)> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10 * 60);
    loop {
        tokio::time::sleep(Duration::from_secs(u64::from(session.interval_seconds))).await;
        if tokio::time::Instant::now() >= deadline {
            return Err(DaemonError::installation("approval timed out"));
        }
        match api
            .poll_install(session.session_id, &session.polling_secret)
            .await?
        {
            InstallSessionPollResponse::Pending => {}
            InstallSessionPollResponse::Approved {
                daemon_id,
                credential,
                pairing,
                ..
            } => return Ok((daemon_id, credential, pairing)),
            InstallSessionPollResponse::Denied => {
                return Err(DaemonError::installation("approval was denied"));
            }
            InstallSessionPollResponse::Expired => {
                return Err(DaemonError::installation("approval expired"));
            }
        }
    }
}

pub async fn status(config_path: Option<PathBuf>) -> DaemonResult<()> {
    let paths = paths(config_path)?;
    let config = DaemonConfig::load(&paths.config_file)?;
    let service = service::status()?;
    println!("Daemon: {}", config.daemon_id);
    println!("Service: {service}");
    match read_status(&paths.status_file) {
        Ok(status)
            if runtime_status_is_current(
                &status,
                config.daemon_id,
                unix_time(),
                daemon_process_runs(status.pid, &paths),
            ) =>
        {
            println!("Control: connected (pid {})", status.pid);
            if status.recovery_pending > 0 {
                println!(
                    "Agent recovery: {} sessions pending",
                    status.recovery_pending
                );
            }
        }
        Ok(status) => println!(
            "Control: disconnected{}",
            if status.recovery_pending > 0 {
                format!(" (recovering {} Agent sessions)", status.recovery_pending)
            } else if status.connected {
                " (stale runtime status)".into()
            } else {
                status
                    .detail
                    .map(|detail| format!(" ({detail})"))
                    .unwrap_or_default()
            }
        ),
        Err(_) => println!("Control: no runtime status"),
    }
    let database = paths.state_dir.join("stoa.db");
    if database.exists()
        && let Ok(pool) = crate::db::connect(&database).await
        && let Ok(held) = crate::reconcile_guard::held(&pool).await
        && !held.is_empty()
    {
        println!(
            "Held: {} runtimes kept from a doubtful Server Pane list; see `stoa daemon reconcile`",
            held.len()
        );
    }
    // Each Agent Host slot that runs a Host; the first one is reported even when it does not.
    for slot in 0..crate::config::AGENT_HOST_SLOTS {
        let endpoint = paths.agent_slot_endpoint(slot);
        match crate::agent_host::status(&endpoint, config.daemon_id).await {
            Ok(status) => {
                let panes = crate::agent_host::inventory(&endpoint, config.daemon_id)
                    .await
                    .map_or_else(
                        |_| "Panes: unavailable".into(),
                        |panes| format!("Panes: {}", panes.len()),
                    );
                let compat = if status.generation < crate::agent_host::COMPATIBLE_GENERATION {
                    " (update required)"
                } else {
                    ""
                };
                println!(
                    "Agent Host slot {slot}: generation {} ({}); {panes}{compat}",
                    status.generation, status.version
                );
            }
            Err(error) if slot == 0 => println!("Agent Host slot 0: unavailable ({error})"),
            Err(_) => {}
        }
    }
    match terminal_host::status(&paths.state_dir, config.daemon_id).await {
        Ok(status) => println!(
            "Terminal Host FD: {}; sessions: {}; exited: {}",
            format_file_descriptors(status.file_descriptors),
            status.sessions,
            status.exited_sessions,
        ),
        Err(error) => println!("Terminal Host FD: unavailable ({error})"),
    }
    Ok(())
}

fn format_file_descriptors(usage: Option<FileDescriptorUsage>) -> String {
    let Some(usage) = usage else {
        return "unavailable".into();
    };
    match (usage.soft_limit, usage.headroom) {
        (Some(limit), Some(headroom)) => {
            format!("{} / {limit} open ({headroom} headroom)", usage.open)
        }
        _ => format!("{} open (limit unavailable)", usage.open),
    }
}

fn runtime_status_is_current(
    status: &crate::runtime::RuntimeStatus,
    daemon_id: stoa_domain::DaemonId,
    now: u64,
    process_matches: bool,
) -> bool {
    status.connected
        && status.daemon_id == daemon_id
        && now.saturating_sub(status.updated_at) <= 45
        && process_matches
}

/// Whether `pid` is the Daemon the service runs (`Paths::daemon_program`).
fn daemon_process_runs(pid: u32, paths: &Paths) -> bool {
    daemon_process_matches(pid, &paths.daemon_program())
}

#[cfg(target_os = "linux")]
fn daemon_process_matches(pid: u32, expected_binary: &Path) -> bool {
    let Ok(actual) = std::fs::read_link(format!("/proc/{pid}/exe")) else {
        return false;
    };
    let expected =
        std::fs::canonicalize(expected_binary).unwrap_or_else(|_| expected_binary.to_path_buf());
    actual == expected
}

#[cfg(target_os = "macos")]
fn daemon_process_matches(pid: u32, expected_binary: &Path) -> bool {
    crate::process::command("ps")
        .args(["-p", &pid.to_string(), "-o", "command="])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .is_some_and(|command| {
            command.contains(expected_binary.to_string_lossy().as_ref())
                && command.contains("daemon run")
        })
}

#[cfg(target_os = "windows")]
fn daemon_process_matches(pid: u32, _expected_binary: &Path) -> bool {
    crate::process::command("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).to_ascii_lowercase())
        .is_some_and(|output| output.contains("stoa.exe"))
}

pub async fn restart(agent_hosts: bool, terminal_host: bool, all_hosts: bool) -> DaemonResult<()> {
    if all_hosts {
        let paths = Paths::discover()?;
        crate::host_upgrade::refresh_host_binaries(&paths)?;
        service::restart_hosts()?;
        crate::host_upgrade::remove_replaced_agent_hosts(&paths);
    } else if agent_hosts {
        let paths = Paths::discover()?;
        let config = DaemonConfig::load(&paths.config_file)?;
        crate::host_upgrade::replace_agent_hosts(&paths, config.daemon_id).await?;
    } else if terminal_host {
        let paths = Paths::discover()?;
        crate::host_upgrade::refresh_terminal_host_binary(&paths)?;
        service::restart_terminal_host()?;
    } else {
        service::validate_host_supervision()?;
    }
    service::restart()?;
    println!(
        "{} restart requested.",
        if all_hosts {
            "All Host services"
        } else if agent_hosts {
            "Daemon and Agent Hosts"
        } else if terminal_host {
            "Daemon and Terminal Host"
        } else {
            "Daemon"
        }
    );
    Ok(())
}

/// Prints a one-time invitation that registers a device to use this Daemon.
pub async fn pair(paths: &Paths) -> DaemonResult<()> {
    let invite = pair_from_paths(paths).await?;
    println!("Open this link on the device to register, within 10 minutes:");
    println!("{}", invite.url);
    if std::io::IsTerminal::is_terminal(&std::io::stdout()) {
        match invitation_qr(&invite.url) {
            Some(qr) => println!("{qr}"),
            None => println!("The link is too long for a QR code; copy it to the device."),
        }
    }
    println!("The link works once and expires at {}.", invite.expires_at);
    Ok(())
}

/// The invitation as a QR code of light blocks for a phone's camera. Terminals are mostly dark,
/// so the code is drawn light-on-dark; phone scanners read either way round. `None` when the
/// link, whose origin is the Server's, is longer than a QR code holds.
fn invitation_qr(url: &str) -> Option<String> {
    use qrcode::render::unicode::Dense1x2;
    let code = qrcode::QrCode::new(url.as_bytes()).ok()?;
    Some(
        code.render::<Dense1x2>()
            .dark_color(Dense1x2::Light)
            .light_color(Dense1x2::Dark)
            .quiet_zone(true)
            .build(),
    )
}

pub(crate) async fn pair_from_paths(paths: &Paths) -> DaemonResult<stoa_protocol::AccessInvite> {
    request_invitation(paths).await?.remember(paths).await
}

/// An invitation the Server has made, whose key the Daemon has not stored yet.
pub(crate) struct RequestedInvitation {
    invite: stoa_protocol::AccessInvite,
    secret: crate::e2e::Key,
}

/// Asks the Server for an invitation. It opens no files, so dropping it stops it cleanly.
pub(crate) async fn request_invitation(paths: &Paths) -> DaemonResult<RequestedInvitation> {
    let config = DaemonConfig::load(&paths.config_file)?;
    let credential = crate::config::read_credential(&paths.credential_file)?;
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    let secret = rand::random();
    let verifier = URL_SAFE_NO_PAD.encode(Sha256::digest(crate::e2e::redeem_proof(&secret)));
    let invite = ServerApi::new(config.server_url)?
        .create_invite(config.daemon_id, &credential, verifier)
        .await?;
    Ok(RequestedInvitation { invite, secret })
}

impl RequestedInvitation {
    /// Stores the invitation's key in the Daemon's database and gives the link that carries it.
    /// It opens the database, so run it to its end: it closes the database before returning.
    pub(crate) async fn remember(self, paths: &Paths) -> DaemonResult<stoa_protocol::AccessInvite> {
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        let Self { mut invite, secret } = self;
        let database = crate::db::connect(&paths.state_dir.join("stoa.db")).await?;
        let remembered = crate::e2e::keys::remember_invitation(
            &database,
            invite.invite_id,
            &crate::e2e::confirm_key(&secret),
        )
        .await;
        database.close().await;
        remembered?;
        let mut url = Url::parse(&invite.url)?;
        url.set_fragment(Some(&URL_SAFE_NO_PAD.encode(secret)));
        invite.url = url.to_string();
        Ok(invite)
    }
}

#[cfg(feature = "test-support")]
pub mod test_support {
    use super::*;

    /// Register through the CLI's flow, giving `setup_code` as `--setup-code` would with nobody to
    /// ask, and store its config and credential in an isolated root.
    pub async fn register_at(
        server_url: Url,
        paths: &Paths,
        setup_code: Option<String>,
    ) -> DaemonResult<()> {
        let setup_code = SetupCode {
            given: setup_code,
            ask: None,
        };
        let registration = register(server_url, None, setup_code).await?;
        paths.prepare()?;
        save_registration(paths, &registration).await
    }

    pub async fn pair_at(paths: &Paths) -> stoa_protocol::AccessInvite {
        pair_from_paths(paths).await.unwrap()
    }
}

/// Shows the runtimes the reconcile guard holds, or accepts the Server's next Pane list.
pub async fn reconcile(accept: bool) -> DaemonResult<()> {
    let paths = Paths::discover()?;
    let pool = crate::db::connect(&paths.state_dir.join("stoa.db")).await?;
    let held = crate::reconcile_guard::held(&pool).await?;
    if held.is_empty() {
        println!("Nothing is held. The Daemon closes what the Server's Pane list leaves out.");
        return Ok(());
    }
    for pane in &held {
        println!(
            "{} {} held since {}: {}",
            match pane.kind {
                crate::reconcile_guard::RuntimeKind::Terminal => "Terminal",
                crate::reconcile_guard::RuntimeKind::Agent => "Agent",
            },
            pane.pane_id,
            pane.held_at,
            pane.reason.explanation()
        );
    }
    if !accept {
        println!(
            "They keep running without a Pane. If the Server's Pane list is right, close them with \
             `stoa daemon reconcile --accept`. If the Server lost Panes, restore its database first."
        );
        return Ok(());
    }
    service::validate_host_supervision()?;
    crate::reconcile_guard::accept_next(&pool).await?;
    pool.close().await;
    service::restart()?;
    println!(
        "Daemon restart requested. It accepts the Server's next Pane list and closes the {} held \
         runtimes it leaves out.",
        held.len()
    );
    Ok(())
}

pub async fn uninstall(purge: bool) -> DaemonResult<()> {
    let paths = Paths::discover()?;
    // The services stop first, verified, so nothing removed below is still in use and a Daemon
    // left running never keeps the Host connected after an uninstall that reported success.
    service::uninstall()?;
    ensure_daemon_stopped(&paths).await?;
    if purge
        && let (Ok(config), Ok(credential)) = (
            DaemonConfig::load(&paths.config_file),
            crate::config::read_credential(&paths.credential_file),
        )
        && let Err(error) = ServerApi::new(config.server_url.clone())?
            .revoke_credential(config.daemon_id, &credential)
            .await
    {
        eprintln!("Warning: central credential revocation failed: {error}");
    }
    if purge {
        #[cfg(target_os = "macos")]
        cli_path::remove_command(&paths)?;
        let kept = purge_local_files(&paths)?;
        println!("Daemon service and local configuration/state removed.");
        if !kept.is_empty() {
            println!("Kept entries the Daemon did not create:");
            for path in kept {
                println!("  {}", path.display());
            }
        }
    } else {
        println!("Daemon service removed; local configuration and state were preserved.");
    }
    Ok(())
}

/// How long an uninstall waits for the Daemon's process to end once its service stopped.
const STOP_WAIT: Duration = Duration::from_secs(10);

/// Fails unless the Daemon process `status.json` names has ended.
async fn ensure_daemon_stopped(paths: &Paths) -> DaemonResult<()> {
    let Ok(status) = read_status(&paths.status_file) else {
        return Ok(());
    };
    let deadline = tokio::time::Instant::now() + STOP_WAIT;
    while daemon_process_runs(status.pid, paths) {
        if tokio::time::Instant::now() >= deadline {
            return Err(DaemonError::installation(format!(
                "the Daemon (pid {}) is still running after its service was removed; stop it and run the uninstall again",
                status.pid
            )));
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Ok(())
}

/// Removes what the Daemon created in its log, state and config directories and, on macOS and
/// Linux, its stable binary, then each directory that leaves empty, and returns the entries it
/// kept because the Daemon did not create them. On Windows the binary stays: it is the program
/// running the uninstall, which Windows does not let it delete.
fn purge_local_files(paths: &Paths) -> DaemonResult<Vec<PathBuf>> {
    let mut kept = remove_owned(&paths.log_dir, paths, is_daemon_log)?;
    kept.extend(remove_owned(&paths.state_dir, paths, |name| {
        STATE_FILES.contains(&name)
            || STATE_DIRECTORIES.contains(&name)
            || is_staged_copy(name, STATE_FILES)
    })?);
    #[cfg(unix)]
    kept.extend(remove_binary(paths)?);
    kept.extend(remove_owned(&paths.config_dir, paths, |name| {
        CONFIG_FILES.contains(&name) || is_staged_copy(name, CONFIG_FILES)
    })?);
    Ok(kept)
}

/// Files the Daemon writes in its config directory. Uninstall has already removed the Windows
/// Task definitions unless an earlier attempt stopped half-way.
const CONFIG_FILES: &[&str] = &[
    "config.json",
    "credential",
    crate::e2e::keys::HOST_KEYS_FILE,
    #[cfg(windows)]
    "task.xml",
    #[cfg(windows)]
    "agent-task.xml",
    #[cfg(windows)]
    "terminal-task.xml",
    // The other Agent Host slots' Tasks, `service::agent_slot_task_file_name`.
    #[cfg(windows)]
    "agent-host-secondary-task.xml",
    #[cfg(windows)]
    "agent-host-2-task.xml",
    #[cfg(windows)]
    "agent-host-3-task.xml",
];

/// Files the Daemon, its Hosts and its updater write in the state directory.
const STATE_FILES: &[&str] = &[
    "status.json",
    "stoa.db",
    "stoa.db-wal",
    "stoa.db-shm",
    "stoa.db-journal",
    "stoa.db-migrate.lock",
    "agent-recovery.json",
    "identity-cache-v2.json",
    "update.lock",
    #[cfg(windows)]
    "pending-upgrade.json",
    #[cfg(unix)]
    "control.sock",
    #[cfg(unix)]
    "terminal.sock",
    #[cfg(unix)]
    "agent-host.sock",
    #[cfg(unix)]
    "terminal-host.sock",
];

/// Directories the Daemon, its Hosts and its updater create in the state directory, removed with
/// everything in them.
const STATE_DIRECTORIES: &[&str] = &[
    "draft-receipts",
    "metadata",
    "agent-providers",
    "agent-host",
    // The other Agent Host slots, `config::agent_slot_dir_name` up to `AGENT_HOST_SLOTS`.
    "agent-host-secondary",
    "agent-host-2",
    "agent-host-3",
    "terminal-host",
    // The Terminal Host's shell startup files and agent command shims.
    "terminal-shell",
    "updates",
    // The service's copy of the binary: Windows' GUI copy, the macOS Daemon's bundle.
    #[cfg(any(windows, target_os = "macos"))]
    "daemon-service",
];

/// Removes the stable binary. On macOS it lives in Stoa's own `bin` directory, which goes too once
/// empty; on Linux it is the `stoa` command in the user's `~/.local/bin`, which stays.
#[cfg(unix)]
fn remove_binary(paths: &Paths) -> DaemonResult<Vec<PathBuf>> {
    #[cfg(target_os = "macos")]
    {
        let directory = paths
            .binary
            .parent()
            .ok_or_else(|| DaemonError::installation("the stable binary has no directory"))?;
        let binary = paths
            .binary
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| DaemonError::installation("the stable binary has no name"))?;
        let owned = [binary];
        remove_owned(directory, paths, |name| {
            owned.contains(&name) || is_staged_copy(name, &owned)
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        match std::fs::remove_file(&paths.binary) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
            _ => Ok(Vec::new()),
        }
    }
}

/// The rolling `daemon.<date>.log` files of `daemon run`.
fn is_daemon_log(name: &str) -> bool {
    name.starts_with("daemon.") && name.ends_with(".log")
}

/// `atomic_write` stages each file as `<stem>.tmp-<pid>` beside it, which a crash can leave.
fn is_staged_copy(name: &str, files: &[&str]) -> bool {
    files.iter().any(|file| {
        Path::new(file)
            .with_extension("tmp-")
            .to_str()
            .and_then(|prefix| name.strip_prefix(prefix))
            .is_some_and(|pid| !pid.is_empty() && pid.bytes().all(|byte| byte.is_ascii_digit()))
    })
}

/// Removes the entries of `directory` that `owned` accepts, then `directory` itself if that
/// leaves it empty. Another Daemon directory or the binary inside it is neither removed nor
/// reported here. Returns the other entries, which stay.
fn remove_owned(
    directory: &Path,
    paths: &Paths,
    owned: impl Fn(&str) -> bool,
) -> DaemonResult<Vec<PathBuf>> {
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let nested = [
        paths.config_dir.as_path(),
        paths.state_dir.as_path(),
        paths.log_dir.as_path(),
        paths.binary.parent().unwrap_or(&paths.binary),
    ];
    let mut kept = Vec::new();
    for entry in entries {
        let path = entry?.path();
        if nested.contains(&path.as_path()) {
            continue;
        }
        if path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(&owned)
        {
            if std::fs::symlink_metadata(&path)?.is_dir() {
                std::fs::remove_dir_all(&path)?;
            } else {
                std::fs::remove_file(&path)?;
            }
        } else {
            kept.push(path);
        }
    }
    if std::fs::read_dir(directory)?.next().is_none() {
        std::fs::remove_dir(directory)?;
    }
    Ok(kept)
}

async fn wait_until_ready(
    paths: &Paths,
    daemon_id: stoa_domain::DaemonId,
    started_at: u64,
) -> DaemonResult<()> {
    wait_until_ready_version(paths, daemon_id, started_at, None, None, None).await
}

pub(crate) async fn wait_until_ready_version(
    paths: &Paths,
    daemon_id: stoa_domain::DaemonId,
    started_at: u64,
    expected_version: Option<&str>,
    expected_commit: Option<&str>,
    previous_pid: Option<u32>,
) -> DaemonResult<()> {
    let began = tokio::time::Instant::now();
    loop {
        let current = read_status(&paths.status_file).ok().filter(|status| {
            status.daemon_id == daemon_id
                && unix_time().saturating_sub(status.updated_at) <= 45
                && daemon_process_runs(status.pid, paths)
                && status.updated_at >= started_at
                && previous_pid != Some(status.pid)
                && expected_version
                    .is_none_or(|expected| status.version.as_deref() == Some(expected))
                && expected_commit.is_none_or(|expected| {
                    status.build_commit.as_deref().is_some_and(|actual| {
                        actual.starts_with(expected) || expected.starts_with(actual)
                    })
                })
        });
        match readiness_decision(current.as_ref(), began.elapsed()) {
            ReadinessDecision::Ready => return Ok(()),
            ReadinessDecision::Failed => {
                return Err(DaemonError::installation(
                    "new Daemon did not start or stopped responding",
                ));
            }
            ReadinessDecision::Pending => return Err(DaemonError::ReadinessPending),
            ReadinessDecision::Wait => tokio::time::sleep(Duration::from_millis(250)).await,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ReadinessDecision {
    Wait,
    Ready,
    Pending,
    Failed,
}

fn readiness_decision(
    status: Option<&crate::runtime::RuntimeStatus>,
    elapsed: Duration,
) -> ReadinessDecision {
    if status.is_some_and(|s| s.connected && s.recovery_pending == 0) {
        return ReadinessDecision::Ready;
    }
    // A healthy local process must not be rolled back simply because a Server deploy
    // overlaps the upgrade, or a Provider history request needs another retry.
    if status.is_some_and(|s| s.local_ready) {
        return if elapsed < Duration::from_secs(300) {
            ReadinessDecision::Wait
        } else {
            ReadinessDecision::Pending
        };
    }
    if elapsed >= Duration::from_secs(20) {
        ReadinessDecision::Failed
    } else {
        ReadinessDecision::Wait
    }
}

fn paths(config_path: Option<PathBuf>) -> DaemonResult<Paths> {
    config_path.map_or_else(Paths::discover, Paths::from_config_file)
}

fn normalized_origin(url: &Url) -> String {
    url.origin().ascii_serialization()
}

/// The approval page to open in a browser. The URL comes from the Server's answer, so only the
/// approval page of the Server this Host registers with, for the code it gave, is opened: never
/// another site, another page or another kind of link.
fn approval_page(server_url: &Url, user_code: &str, verification_url: &str) -> Option<Url> {
    let plain = !user_code.is_empty()
        && user_code
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    let page = server_url
        .join(&format!("install/approve/{user_code}"))
        .ok()?;
    (plain && Url::parse(verification_url).ok()? == page).then_some(page)
}

pub(crate) fn should_open_browser() -> bool {
    cfg!(any(target_os = "macos", target_os = "windows")) || crate::env::has_linux_display()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::RuntimeStatus;

    #[test]
    fn only_an_approval_page_of_the_server_opens_in_a_browser() {
        let server: Url = "https://stoa.example.com/".parse().unwrap();
        let page = "https://stoa.example.com/install/approve/ABCD-2345";
        assert!(approval_page(&server, "ABCD-2345", page).is_some());
        for elsewhere in [
            "https://stoa.example.com.evil.example/install/approve/ABCD-2345",
            "http://stoa.example.com/install/approve/ABCD-2345",
            "https://stoa.example.com:8443/install/approve/ABCD-2345",
            "https://evil.example@stoa.example.com/install/approve/ABCD-2345",
            "https://stoa.example.com/install/approve/ABCD-2345?next=/elsewhere",
            "https://stoa.example.com/install/approve/ABCD-2345#elsewhere",
            "https://stoa.example.com/install/approve/WXYZ-6789",
            "https://stoa.example.com/download/stoa.pkg",
            "file:///Applications/Calculator.app",
            "javascript:alert(1)",
            "not a url",
        ] {
            assert!(
                approval_page(&server, "ABCD-2345", elsewhere).is_none(),
                "{elsewhere}"
            );
        }
        // A code that would lead the page elsewhere on the Server.
        assert!(
            approval_page(
                &server,
                "../../download",
                "https://stoa.example.com/download"
            )
            .is_none()
        );
        // A Server under a path keeps its approval page under it.
        let under: Url = "https://example.com/stoa/".parse().unwrap();
        assert!(
            approval_page(
                &under,
                "ABCD-2345",
                "https://example.com/stoa/install/approve/ABCD-2345"
            )
            .is_some()
        );
    }

    #[test]
    fn an_invitation_draws_as_a_square_qr_code_of_half_blocks() {
        let qr = invitation_qr(
            "https://stoa.team.example/pair/ABCDE-FGHJK#BZ1u9e2JezJDM-pPIRFj-uS1yzDb3NJiQardKLYRl8U",
        )
        .unwrap();
        let rows: Vec<&str> = qr.lines().collect();
        let width = rows[0].chars().count();
        assert!(rows.iter().all(|row| row.chars().count() == width));
        // Two modules per character row, with the quiet zone on every side.
        assert!(width > 29 && rows.len() * 2 >= width);
        assert!(
            qr.chars()
                .all(|c| matches!(c, ' ' | '█' | '▀' | '▄' | '\n'))
        );
        let long = format!("https://{}.example/pair/ABCDE-FGHJK", "a".repeat(3000));
        assert_eq!(invitation_qr(&long), None);
    }

    #[test]
    fn stale_or_dead_runtime_status_is_not_connected() {
        let daemon_id = stoa_domain::DaemonId::new();
        let mut status = RuntimeStatus {
            daemon_id,
            pid: 42,
            connected: true,
            local_ready: true,
            recovery_pending: 0,
            updated_at: 100,
            detail: None,
            version: None,
            build_commit: None,
        };
        assert!(runtime_status_is_current(&status, daemon_id, 145, true));
        status.recovery_pending = 1;
        assert!(runtime_status_is_current(&status, daemon_id, 145, true));
        assert!(!runtime_status_is_current(&status, daemon_id, 146, true));
        assert!(!runtime_status_is_current(&status, daemon_id, 110, false));
        assert!(!runtime_status_is_current(
            &status,
            stoa_domain::DaemonId::new(),
            110,
            true,
        ));
    }

    #[test]
    fn upgrade_distinguishes_local_failure_from_server_and_history_recovery() {
        let mut status = RuntimeStatus {
            daemon_id: stoa_domain::DaemonId::new(),
            pid: 42,
            connected: false,
            local_ready: true,
            recovery_pending: 0,
            updated_at: 100,
            detail: None,
            version: Some("0.2.75".into()),
            build_commit: None,
        };
        assert_eq!(
            readiness_decision(Some(&status), Duration::from_secs(25)),
            ReadinessDecision::Wait
        );
        assert_eq!(
            readiness_decision(Some(&status), Duration::from_secs(300)),
            ReadinessDecision::Pending
        );
        status.connected = true;
        status.recovery_pending = 2;
        assert_eq!(
            readiness_decision(Some(&status), Duration::from_secs(60)),
            ReadinessDecision::Wait
        );
        status.recovery_pending = 0;
        assert_eq!(
            readiness_decision(Some(&status), Duration::from_secs(60)),
            ReadinessDecision::Ready
        );
        assert_eq!(
            readiness_decision(None, Duration::from_secs(20)),
            ReadinessDecision::Failed
        );
        status.connected = false;
        status.local_ready = false;
        assert_eq!(
            readiness_decision(Some(&status), Duration::from_secs(20)),
            ReadinessDecision::Failed
        );
    }

    #[test]
    fn file_descriptor_status_reports_limit_and_headroom() {
        assert_eq!(
            format_file_descriptors(Some(FileDescriptorUsage {
                open: 148,
                soft_limit: Some(4_096),
                headroom: Some(3_948),
            })),
            "148 / 4096 open (3948 headroom)"
        );
        assert_eq!(format_file_descriptors(None), "unavailable");
    }

    fn paths_under(
        root: &Path,
        config_dir: &str,
        state_dir: &str,
        log_dir: &str,
        binary: &str,
    ) -> Paths {
        let state = root.join(state_dir);
        Paths {
            config_dir: root.join(config_dir),
            config_file: root.join(config_dir).join("config.json"),
            credential_file: root.join(config_dir).join("credential"),
            status_file: state.join("status.json"),
            agent_binary: state.join("agent-host/stoa-agent-host"),
            terminal_binary: state.join("terminal-host/stoa-terminal-host"),
            state_dir: state,
            log_dir: root.join(log_dir),
            binary: root.join(binary),
            uploads_dir: root.join("uploads"),
        }
    }

    fn write(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"x").unwrap();
    }

    #[test]
    fn purge_removes_every_agent_host_slot() {
        for slot in 1..crate::config::AGENT_HOST_SLOTS {
            assert!(STATE_DIRECTORIES.contains(&crate::config::agent_slot_dir_name(slot).as_str()));
            #[cfg(windows)]
            assert!(
                CONFIG_FILES.contains(&crate::service::agent_slot_task_file_name(slot).as_str())
            );
        }
    }

    #[test]
    fn purge_removes_only_what_the_daemon_created() {
        let root = std::env::temp_dir().join(format!("stoa-purge-test-{}", uuid::Uuid::now_v7()));
        // Linux and Windows keep logs inside the state directory.
        let paths = paths_under(&root, "config", "state", "state/logs", "bin/stoa");
        for owned in [
            "config/config.json",
            "config/credential",
            "config/credential.tmp-4242",
            "state/status.json",
            "state/status.tmp-17",
            "state/stoa.db",
            "state/stoa.db-wal",
            "state/stoa.db-shm",
            "state/update.lock",
            "state/agent-host/stoa-agent-host",
            "state/terminal-host/stoa-terminal-host",
            "state/agent-providers/settings.json",
            "state/updates/build-cache/target",
            "state/draft-receipts/pane.json",
            "state/agent-recovery.tmp-76820",
            "state/terminal-shell/bin/claude",
            "state/logs/daemon.2026-10-25.log",
            "bin/stoa",
        ] {
            write(&root.join(owned));
        }
        for foreign in [
            "state/android-release/upload-keystore.jks",
            // Written by the owner, not the Daemon.
            "state/acp-providers.json",
            "state/status.tmp-old",
            "state/logs/other.log",
        ] {
            write(&root.join(foreign));
        }

        let kept = purge_local_files(&paths).unwrap();

        let mut kept = kept
            .iter()
            .map(|path| path.strip_prefix(&root).unwrap().to_path_buf())
            .collect::<Vec<_>>();
        kept.sort();
        assert_eq!(
            kept,
            [
                "state/acp-providers.json",
                "state/android-release",
                "state/logs/other.log",
                "state/status.tmp-old",
            ]
            .map(PathBuf::from)
        );
        assert!(
            root.join("state/android-release/upload-keystore.jks")
                .is_file()
        );
        // Windows does not let the running binary delete itself.
        assert_eq!(root.join("bin/stoa").is_file(), cfg!(windows));
        assert!(!root.join("config").exists());
        for removed in [
            "state/status.json",
            "state/stoa.db-wal",
            "state/attachments",
            "state/agent-host",
            "state/updates",
            "state/metadata",
            "state/agent-recovery.tmp-76820",
            "state/terminal-shell",
            "state/logs/daemon.2026-10-25.log",
        ] {
            assert!(!root.join(removed).exists(), "{removed} remains");
        }

        // macOS keeps the state directory and the binary inside the config directory.
        let paths = paths_under(
            &root.join("macos"),
            "Stoa",
            "Stoa/state",
            "Logs/Stoa",
            "Stoa/bin/stoa",
        );
        for path in [
            "macos/Stoa/config.json",
            "macos/Stoa/credential",
            "macos/Stoa/bin/stoa",
            "macos/Stoa/bin/stoa.tmp-311",
            "macos/Stoa/state/status.json",
            "macos/Stoa/state/terminal-shell/zsh/.zshrc",
            "macos/Stoa/state/terminal-host/stoa-terminal-host",
            "macos/Logs/Stoa/daemon.2026-10-24.log",
        ] {
            write(&root.join(path));
        }
        assert!(purge_local_files(&paths).unwrap().is_empty());
        assert!(!root.join("macos/Stoa/state").exists());
        assert!(!root.join("macos/Logs/Stoa").exists());
        assert!(!root.join("macos/Stoa/config.json").exists());
        // Nothing of Stoa's stays on macOS, not even its bin directory.
        #[cfg(target_os = "macos")]
        assert!(!root.join("macos/Stoa").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A Host approved from its link keeps the key that confirms the approving device, under the
    /// pairing's invite ID, for the Daemon to find when that device's hello arrives.
    #[tokio::test]
    async fn a_host_approved_from_its_link_remembers_the_approving_devices_pairing() {
        let root = std::env::temp_dir().join(format!("stoa-approval-{}", uuid::Uuid::now_v7()));
        let paths = Paths::from_root(root.clone()).unwrap();
        paths.prepare().unwrap();
        let secret: crate::e2e::Key = rand::random();
        let invite_id = uuid::Uuid::now_v7();
        let registration = Registration {
            config: DaemonConfig {
                server_url: "https://stoa.example.com/".parse().unwrap(),
                daemon_id: stoa_domain::DaemonId::new(),
            },
            credential: "credential".into(),
            pairing: Some(ApprovalPairing {
                pairing: stoa_protocol::InstallPairing {
                    invite_id,
                    device_id: uuid::Uuid::now_v7(),
                    device_name: "Chrome · macOS".into(),
                },
                secret,
            }),
        };
        save_registration(&paths, &registration).await.unwrap();
        let database = crate::db::connect(&paths.state_dir.join("stoa.db"))
            .await
            .unwrap();
        let stored: Vec<u8> =
            sqlx::query_scalar("SELECT confirm_key FROM e2e_invite_keys WHERE invite_id = ?")
                .bind(invite_id.to_string())
                .fetch_one(&database)
                .await
                .unwrap();
        assert_eq!(stored, crate::e2e::confirm_key(&secret));
        database.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn development_root_must_exist_and_be_empty() {
        let root = std::env::temp_dir().join(format!(
            "stoa-development-root-validation-{}",
            uuid::Uuid::now_v7()
        ));
        assert!(validate_development_root(&root).is_err());
        std::fs::create_dir(&root).unwrap();
        assert!(validate_development_root(&root).is_ok());
        std::fs::write(root.join("owned"), b"test").unwrap();
        assert!(validate_development_root(&root).is_err());
        std::fs::remove_file(root.join("owned")).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[tokio::test]
    async fn the_first_host_of_an_empty_server_asks_the_person_for_its_setup_code() {
        let root = std::env::temp_dir().join(format!("stoa-setup-code-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir(&root).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server_url = Url::parse(&format!("http://{address}/")).unwrap();
        let config = stoa_server::config::ServeConfig {
            listen: address,
            database_url: format!("sqlite://{}?mode=rwc", root.join("server.db").display()),
            public_url: server_url.to_string(),
            browser_base: None,
            web_root: root.clone(),
            host_registration: stoa_server::config::HostRegistration::Approval,
            push_token_key: None,
            fcm_service_account: None,
            push_relay_url: None,
            push_relay_service: false,
            release_dir: root.join("releases"),
            releases_url: None,
            daemon_auto_update: true,
            otlp_endpoint: None,
            otlp_authorization: None,
        }
        .validate()
        .unwrap();
        let database = stoa_server::db::connect(&config.database_url)
            .await
            .unwrap();
        let state = stoa_server::AppState::new(database.clone(), config);
        let setup_code = state.setup_code.clone();
        let app = stoa_server::router(state)
            .into_make_service_with_connect_info::<std::net::SocketAddr>();
        let server = stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        }));

        // With nobody to ask, the error says how to give the code.
        let Err(error) = register(server_url.clone(), None, SetupCode::none()).await else {
            panic!("an empty Server needs its setup code");
        };
        assert_eq!(
            error.to_string(),
            DaemonError::installation(stoa_text::text!("daemon.install.setupCodeMissing"))
                .to_string()
        );

        // A person at the terminal is asked again after a wrong code.
        let code = setup_code.current().unwrap();
        let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let ask = {
            let asked = asked.clone();
            Box::new(move |wrong: bool| {
                asked.lock().unwrap().push(wrong);
                Ok(if wrong {
                    code.clone()
                } else {
                    "AAAA-AAAA-AAAA-AAAA".into()
                })
            })
        };
        let given = SetupCode {
            given: None,
            ask: Some(ask),
        };
        let registered = register(server_url.clone(), None, given).await.unwrap();
        assert_eq!(*asked.lock().unwrap(), [false, true]);
        assert!(!registered.credential.is_empty());
        assert_eq!(registered.config.server_url, server_url);
        // The first Host registers at once; there is no device to pair with yet.
        assert!(registered.pairing.is_none());
        assert_eq!(setup_code.current(), None);

        // That install saved its credential, but its Daemon never connected. An install without a
        // code repairs it, as does one with a code while the Server accepts the credential.
        let paths = Paths::from_root(root.join("host")).unwrap();
        paths.prepare().unwrap();
        save_registration(&paths, &registered).await.unwrap();
        assert!(!superseded(&paths, &server_url, None).await.unwrap());
        assert!(
            !superseded(&paths, &server_url, Some("AAAA-AAAA-AAAA-AAAA"))
                .await
                .unwrap()
        );
        // Once a retry elsewhere spent a newer code, the given code registers this Host afresh.
        let newer = {
            let setup_code = setup_code.clone();
            SetupCode {
                given: None,
                ask: Some(Box::new(move |_| Ok(setup_code.current().unwrap()))),
            }
        };
        register(server_url.clone(), None, newer).await.unwrap();
        assert!(
            superseded(&paths, &server_url, Some("AAAA-AAAA-AAAA-AAAA"))
                .await
                .unwrap()
        );
        assert!(!superseded(&paths, &server_url, None).await.unwrap());

        drop(server);
        database.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }
}
