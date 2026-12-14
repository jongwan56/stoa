use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use ed25519_dalek::{Signature, Verifier, VerifyingKey, pkcs8::DecodePublicKey};
use flate2::read::GzDecoder;
use fs2::FileExt;
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use stoa_domain::DaemonId;

use crate::{
    config::{DaemonConfig, Paths},
    error::{DaemonError, DaemonResult},
    files::atomic_write,
    install::wait_until_ready_version,
    runtime::{read_status, unix_time},
    service,
};

const TAG_PREFIX: &str = "daemon-v";
/// How long the Server may take to name its newest Daemon, and to send the file.
const LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
pub(crate) const DOWNLOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(600);
const MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_BINARY_BYTES: u64 = 256 * 1024 * 1024;
const STALE_STAGING_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);
const LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(120);
const RELEASE_PUBLIC_KEY: &str = stoa_distribution::DAEMON_RELEASE_PUBLIC_KEY;

#[derive(Clone, Debug, Default)]
pub struct UpgradeOptions {
    pub check: bool,
    pub version: Option<String>,
    pub allow_downgrade: bool,
    pub json: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReleaseAsset {
    pub(crate) asset: String,
    pub(crate) size: u64,
    pub(crate) sha256: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpgradeOutput {
    status: &'static str,
    current_version: String,
    target_version: String,
    target: String,
    daemon: bool,
    detail: Option<String>,
}

#[derive(Clone, Debug)]
struct UpgradePlan {
    current: Version,
    target: Version,
    target_name: &'static str,
    update_daemon: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BinaryManifest {
    schema_version: u16,
    version: String,
    tag: String,
    commit: String,
    target: String,
    binary: ReleaseAsset,
}

#[derive(Clone, Copy)]
struct ReleaseTarget {
    triple: &'static str,
    label: &'static str,
    platform: stoa_protocol::ReleasePlatform,
    executable: &'static str,
}

impl ReleaseTarget {
    fn archive(self, version: &Version) -> String {
        format!("stoa-daemon-{version}-{}.tar.gz", self.label)
    }
}

#[cfg(windows)]
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowsApplyRequest {
    expected_version: String,
    expected_commit: String,
    previous_version: String,
    previous_commit: Option<String>,
    daemon_id: DaemonId,
    staged_binary: PathBuf,
    update_daemon: bool,
    handoff_token: uuid::Uuid,
}

pub async fn run(options: UpgradeOptions) -> DaemonResult<()> {
    match run_inner(&options).await {
        Ok(output) => print_output(&output, options.json),
        Err(error) => {
            if options.json {
                let detail = error.to_string();
                let output = UpgradeOutput {
                    status: if matches!(error, DaemonError::ReadinessPending) {
                        "pending"
                    } else if detail.contains("rolled back") {
                        "rolledBack"
                    } else {
                        "failed"
                    },
                    current_version: crate::DAEMON_VERSION.into(),
                    target_version: options.version.unwrap_or_default(),
                    target: platform_target()
                        .map_or("unknown", |platform| platform.triple)
                        .into(),
                    daemon: false,
                    detail: Some(detail),
                };
                let _ = print_output(&output, true);
            }
            Err(error)
        }
    }
}

struct Staging(PathBuf);

impl Drop for Staging {
    fn drop(&mut self) {
        remove_update_cache(&self.0);
    }
}

async fn run_inner(options: &UpgradeOptions) -> DaemonResult<UpgradeOutput> {
    let paths = Paths::discover()?;
    paths.prepare()?;
    let config = DaemonConfig::load(&paths.config_file)?;
    let _lock = wait_for_lock(&paths.state_dir).await?;
    let updates = paths.state_dir.join("updates");
    fs::create_dir_all(&updates)?;
    reap_staging(&updates, STALE_STAGING_AGE)?;
    let staging = updates.join(format!("download-{}", std::process::id()));
    prepare_staging(&staging)?;
    let staging = Staging(staging);

    run_locked(&paths, &config, &staging.0, options).await
}

async fn run_locked(
    paths: &Paths,
    config: &DaemonConfig,
    staging: &Path,
    options: &UpgradeOptions,
) -> DaemonResult<UpgradeOutput> {
    let target = platform_target()?;
    let offered = offered_release(&config.server_url, target).await?;
    let version = Version::parse(&offered.version).map_err(|_| {
        DaemonError::installation("the Server names a Daemon version that is not SemVer")
    })?;
    if let Some(wanted) = options.version.as_deref()
        && wanted != offered.version
    {
        return Err(DaemonError::installation(format!(
            "the Server offers Daemon {version}, not {wanted}"
        )));
    }
    let signed = offered.manifest.as_ref().ok_or_else(|| {
        DaemonError::installation("the Server offers no signed manifest for this Daemon")
    })?;
    verify_manifest_signature(signed.text.as_bytes(), signed.signature.as_bytes())?;
    let manifest: BinaryManifest = serde_json::from_str(&signed.text)?;
    validate_manifest(
        &manifest,
        &format!("{TAG_PREFIX}{version}"),
        &version,
        target,
    )?;

    let current_version = installed_daemon_version(paths).await?;
    let plan = plan_upgrade(version, target, options, current_version)?;
    let output = UpgradeOutput {
        status: if options.check { "checked" } else { "upgraded" },
        current_version: plan.current.to_string(),
        target_version: plan.target.to_string(),
        target: plan.target_name.into(),
        daemon: plan.update_daemon,
        detail: None,
    };

    if options.check {
        return Ok(output);
    }
    if !plan.update_daemon {
        let mut output = output;
        output.status = "checked";
        output.detail = Some("already up to date".into());
        return Ok(output);
    }

    let archive = staging.join(&manifest.binary.asset);
    download(
        &http_client(DOWNLOAD_TIMEOUT)?,
        "the Daemon",
        &offered.url,
        &archive,
        manifest.binary.size,
    )
    .await?;
    verify_asset(&archive, &manifest.binary)?;
    let staged_binary = staging.join(target.executable);
    extract_binary(&archive, &staged_binary, target.executable)?;
    verify_binary_version(&staged_binary, &manifest.version).await?;

    #[cfg(windows)]
    {
        handoff_windows(paths, config.daemon_id, &manifest, &plan, &staged_binary)
    }
    #[cfg(not(windows))]
    {
        apply_upgrade(paths, config.daemon_id, &manifest, &plan, &staged_binary).await?;
        Ok(output)
    }
}

/// Upgrades and Agent Host replacements both swap binaries and end by restarting the Daemon, so
/// they share this lock.
pub(crate) fn acquire_lock(state_dir: &Path) -> DaemonResult<File> {
    fs::create_dir_all(state_dir)?;
    let path = state_dir.join("update.lock");
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    file.try_lock_exclusive()
        .map_err(|_| DaemonError::installation("another Daemon upgrade is already running"))?;
    Ok(file)
}

/// An Agent Host replacement holds the lock for well under a minute, so an automatic upgrade
/// that arrives meanwhile waits instead of failing.
async fn wait_for_lock(state_dir: &Path) -> DaemonResult<File> {
    let deadline = std::time::Instant::now() + LOCK_WAIT;
    loop {
        match acquire_lock(state_dir) {
            Ok(lock) => return Ok(lock),
            Err(error) if std::time::Instant::now() >= deadline => return Err(error),
            Err(_) => tokio::time::sleep(std::time::Duration::from_secs(1)).await,
        }
    }
}

fn prepare_staging(staging: &Path) -> DaemonResult<()> {
    if staging.exists() {
        fs::remove_dir_all(staging)?;
    }
    fs::create_dir_all(staging)?;
    Ok(())
}

fn remove_update_cache(path: &Path) {
    if let Err(error) = fs::remove_dir_all(path)
        && error.kind() != io::ErrorKind::NotFound
    {
        tracing::warn!(target: "stoa_local::process", path = %path.display(), %error, "could not remove Daemon update files");
    }
}

/// Called with the updater lock held. Leave recent staging time to age in case an interrupted
/// updater still has a build child unwinding.
fn reap_staging(updates: &Path, minimum_age: std::time::Duration) -> io::Result<()> {
    for entry in fs::read_dir(updates)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir()
            || !entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix("download-"))
                .is_some_and(|pid| !pid.is_empty() && pid.bytes().all(|byte| byte.is_ascii_digit()))
        {
            continue;
        }
        if entry
            .metadata()?
            .modified()?
            .elapsed()
            .is_ok_and(|age| age >= minimum_age)
        {
            remove_update_cache(&entry.path());
        }
    }
    Ok(())
}

fn extract_binary(archive: &Path, destination: &Path, executable: &str) -> DaemonResult<()> {
    let mut archive = tar::Archive::new(GzDecoder::new(File::open(archive)?));
    let mut entries = archive.entries()?;
    let Some(entry) = entries.next() else {
        return Err(DaemonError::installation("Daemon binary archive is empty"));
    };
    let mut entry = entry?;
    if entry.path()?.as_ref() != Path::new(executable)
        || !entry.header().entry_type().is_file()
        || entry.size() == 0
        || entry.size() > MAX_BINARY_BYTES
    {
        return Err(DaemonError::installation(
            "invalid executable in Daemon binary archive",
        ));
    }
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)?;
    if io::copy(&mut entry, &mut file)? != entry.size() || entries.next().is_some() {
        return Err(DaemonError::installation(
            "Daemon binary archive must contain exactly one executable",
        ));
    }
    set_executable(destination)
}

/// The newest Daemon for `target` that the Server offers (`GET /api/releases`, which needs no
/// session; a Server without release files of its own offers its central Server's). The file and
/// its manifest may come from anywhere: the Daemon takes them only once its own release key has
/// verified the manifest and the file matches it.
async fn offered_release(
    server: &url::Url,
    target: ReleaseTarget,
) -> DaemonResult<stoa_protocol::ReleaseDownload> {
    let list = server
        .join("api/releases")
        .map_err(|error| DaemonError::installation(format!("release list URL: {error}")))?;
    let list: serde_json::Value = http_client(LIST_TIMEOUT)?
        .get(list)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| {
            DaemonError::installation(format!("could not read the Server's releases: {error}"))
        })?
        .json()
        .await
        .map_err(|error| {
            DaemonError::installation(format!("the Server's release list is malformed: {error}"))
        })?;
    choose_release(listed_releases(&list)?, target)
}

/// The Server's list with each download read on its own: one of a product or platform this Daemon
/// does not know, as a later Server lists, leaves out only itself.
fn listed_releases(list: &serde_json::Value) -> DaemonResult<stoa_protocol::Releases> {
    Ok(stoa_protocol::Releases {
        checked_at: list["checkedAt"].as_u64(),
        downloads: list["downloads"]
            .as_array()
            .ok_or_else(|| DaemonError::installation("the Server's release list is malformed"))?
            .iter()
            .filter_map(|entry| serde_json::from_value(entry.clone()).ok())
            .collect(),
    })
}

fn choose_release(
    releases: stoa_protocol::Releases,
    target: ReleaseTarget,
) -> DaemonResult<stoa_protocol::ReleaseDownload> {
    releases
        .downloads
        .into_iter()
        .find(|entry| {
            entry.product == stoa_protocol::ReleaseProduct::Daemon
                && entry.platform == target.platform
        })
        .ok_or_else(|| {
            DaemonError::installation(format!("the Server offers no Daemon for {}", target.triple))
        })
}

pub(crate) fn http_client_builder(timeout: std::time::Duration) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(std::time::Duration::from_secs(10))
}

pub(crate) fn build_http_client(builder: reqwest::ClientBuilder) -> DaemonResult<reqwest::Client> {
    builder
        .build()
        .map_err(|error| DaemonError::installation(format!("HTTP client: {error}")))
}

fn http_client(timeout: std::time::Duration) -> DaemonResult<reqwest::Client> {
    build_http_client(http_client_builder(timeout))
}

/// Downloads `url` to `path`, refusing more than the manifest's `size` bytes. `what` names the
/// download in errors.
pub(crate) async fn download(
    client: &reqwest::Client,
    what: &str,
    url: &str,
    path: &Path,
    size: u64,
) -> DaemonResult<()> {
    if path.exists() {
        return Err(DaemonError::installation(
            "release archive already exists in staging",
        ));
    }
    let mut response = client
        .get(url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| {
            DaemonError::installation(format!("could not download {what}: {error}"))
        })?;
    let mut file = File::create(path)?;
    let mut written = 0u64;
    while let Some(chunk) = response.chunk().await.map_err(|error| {
        DaemonError::installation(format!("the download of {what} broke off: {error}"))
    })? {
        written += chunk.len() as u64;
        if written > size {
            return Err(DaemonError::installation(format!(
                "the download of {what} is larger than its manifest says"
            )));
        }
        file.write_all(&chunk)?;
    }
    file.sync_all()?;
    Ok(())
}

fn validate_manifest(
    manifest: &BinaryManifest,
    tag: &str,
    version: &Version,
    target: ReleaseTarget,
) -> DaemonResult<()> {
    if manifest.schema_version != 1
        || manifest.tag != tag
        || manifest.version != version.to_string()
        || manifest.target != target.triple
    {
        return Err(DaemonError::installation(
            "Daemon binary manifest does not match the release and target",
        ));
    }
    if manifest.commit.len() != 40 || !manifest.commit.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(DaemonError::installation(
            "release manifest has an invalid commit",
        ));
    }
    validate_asset(
        &manifest.binary,
        &target.archive(version),
        MAX_ARCHIVE_BYTES,
    )
}

pub(crate) fn verify_manifest_signature(manifest: &[u8], signature: &[u8]) -> DaemonResult<()> {
    let public = VerifyingKey::from_public_key_pem(RELEASE_PUBLIC_KEY).map_err(|error| {
        DaemonError::installation(format!("embedded release public key is invalid: {error}"))
    })?;
    let signature = STANDARD
        .decode(String::from_utf8_lossy(signature).trim())
        .map_err(|error| {
            DaemonError::installation(format!("invalid manifest signature: {error}"))
        })?;
    let signature = Signature::from_slice(&signature).map_err(|error| {
        DaemonError::installation(format!("invalid manifest signature bytes: {error}"))
    })?;
    public
        .verify(manifest, &signature)
        .map_err(|_| DaemonError::installation("release manifest signature verification failed"))
}

fn plan_upgrade(
    target: Version,
    platform: ReleaseTarget,
    options: &UpgradeOptions,
    current: Version,
) -> DaemonResult<UpgradePlan> {
    if target < current && !options.allow_downgrade {
        return Err(DaemonError::installation(format!(
            "refusing to downgrade {current} to {target} without --allow-downgrade"
        )));
    }
    Ok(UpgradePlan {
        update_daemon: target != current,
        current,
        target,
        target_name: platform.triple,
    })
}

async fn installed_daemon_version(paths: &Paths) -> DaemonResult<Version> {
    let output = crate::process::async_command(&paths.binary)
        .arg("--version")
        .stdin(Stdio::null())
        .output()
        .await?;
    let version = String::from_utf8_lossy(&output.stdout);
    let version = version
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| DaemonError::installation("installed Daemon returned no version"))?;
    Version::parse(version).map_err(|error| {
        DaemonError::installation(format!("installed Daemon version is invalid: {error}"))
    })
}

fn platform_target() -> DaemonResult<ReleaseTarget> {
    use stoa_protocol::ReleasePlatform as Platform;
    let (triple, label, platform, executable) = match (std::env::consts::OS, std::env::consts::ARCH)
    {
        ("macos", "aarch64") => (
            "aarch64-apple-darwin",
            "macos-arm64",
            Platform::MacosArm64,
            "stoa",
        ),
        ("macos", "x86_64") => (
            "x86_64-apple-darwin",
            "macos-x64",
            Platform::MacosX64,
            "stoa",
        ),
        ("linux", "x86_64") => (
            "x86_64-unknown-linux-gnu",
            "linux-x64",
            Platform::LinuxX64,
            "stoa",
        ),
        ("linux", "aarch64") => (
            "aarch64-unknown-linux-gnu",
            "linux-arm64",
            Platform::LinuxArm64,
            "stoa",
        ),
        ("windows", "x86_64") => (
            "x86_64-pc-windows-msvc",
            "windows-x64",
            Platform::WindowsX64,
            "stoa.exe",
        ),
        (os, arch) => {
            return Err(DaemonError::installation(format!(
                "unsupported Daemon upgrade target: {os}-{arch}"
            )));
        }
    };
    Ok(ReleaseTarget {
        triple,
        label,
        platform,
        executable,
    })
}

pub(crate) fn validate_asset(
    asset: &ReleaseAsset,
    expected: &str,
    max_size: u64,
) -> DaemonResult<()> {
    if asset.asset != expected {
        return Err(DaemonError::installation(format!(
            "unexpected release asset: expected {expected}"
        )));
    }
    if asset.size == 0 || asset.size > max_size {
        return Err(DaemonError::installation(
            "release archive size is outside the allowed range",
        ));
    }
    if asset.sha256.len() != 64 || !asset.sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(DaemonError::installation(
            "release archive checksum is invalid",
        ));
    }
    Ok(())
}

pub(crate) fn verify_asset(path: &Path, asset: &ReleaseAsset) -> DaemonResult<()> {
    let metadata = fs::metadata(path)?;
    if metadata.len() != asset.size {
        return Err(DaemonError::installation(format!(
            "release archive size mismatch: expected {}, received {}",
            asset.size,
            metadata.len()
        )));
    }
    let actual = sha256_file(path)?;
    if !actual.eq_ignore_ascii_case(&asset.sha256) {
        return Err(DaemonError::installation(
            "release archive checksum mismatch",
        ));
    }
    Ok(())
}

fn read_bounded(path: &Path, limit: u64) -> DaemonResult<Vec<u8>> {
    if fs::metadata(path)?.len() > limit {
        return Err(DaemonError::installation(format!(
            "release file is too large: {}",
            path.display()
        )));
    }
    Ok(fs::read(path)?)
}

fn sha256_file(path: &Path) -> DaemonResult<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

async fn verify_binary_version(binary: &Path, expected: &str) -> DaemonResult<()> {
    let output = crate::process::async_command(binary)
        .arg("--version")
        .stdin(Stdio::null())
        .output()
        .await?;
    if !output.status.success() {
        return Err(DaemonError::installation(
            "downloaded Daemon binary did not pass its version smoke test",
        ));
    }
    let version = String::from_utf8_lossy(&output.stdout);
    if version.split_whitespace().nth(1) != Some(expected) {
        return Err(DaemonError::installation(format!(
            "downloaded Daemon version mismatch: expected {expected}, found {}",
            version.trim()
        )));
    }
    Ok(())
}

#[cfg(not(windows))]
async fn apply_upgrade(
    paths: &Paths,
    daemon_id: DaemonId,
    manifest: &BinaryManifest,
    plan: &UpgradePlan,
    staged_binary: &Path,
) -> DaemonResult<()> {
    let previous_daemon = paths.binary.with_extension("previous");
    let old_status = read_status(&paths.status_file).ok();
    if plan.update_daemon {
        service::validate_host_supervision()?;
    }
    // A macOS Terminal Host gets a bundle of the build it runs, which launchd starts it from the
    // next time it loads the job; the running one is never touched.
    #[cfg(target_os = "macos")]
    if let Err(error) = crate::host_bundle::ensure_terminal_host(paths, staged_binary, false) {
        tracing::warn!(target: "stoa_local::process", %error, "Could not prepare the Terminal Host's app bundle");
    }
    #[cfg(not(target_os = "macos"))]
    {
        if !paths.terminal_binary.is_file() {
            copy_executable(staged_binary, &paths.terminal_binary)?;
        }
    }
    crate::host_upgrade::install_agent_host_if_missing(paths, staged_binary)?;
    if plan.update_daemon {
        copy_executable(&paths.binary, &previous_daemon)?;
    }
    let outcome = async {
        if plan.update_daemon {
            copy_executable(staged_binary, &paths.binary)?;
            crate::files::prepare_daemon_signature(&paths.binary);
            // The macOS service and shell command use the bundle once it is ready.
            #[cfg(target_os = "macos")]
            crate::host_bundle::install_daemon(paths, staged_binary)?;
        }
        let started_at = unix_time();
        service::install(paths)?;
        wait_until_ready_version(
            paths,
            daemon_id,
            started_at,
            Some(&manifest.version),
            Some(&manifest.commit),
            old_status.as_ref().map(|status| status.pid),
        )
        .await
    }
    .await;
    if let Err(error) = outcome {
        if matches!(error, DaemonError::ReadinessPending) {
            return Err(error);
        }
        rollback(
            paths,
            daemon_id,
            plan,
            &previous_daemon,
            old_status.as_ref(),
        )
        .await?;
        return Err(DaemonError::installation(format!(
            "Daemon upgrade failed and was rolled back: {error}"
        )));
    }
    let _ = fs::remove_file(previous_daemon);
    Ok(())
}

#[cfg(not(windows))]
async fn rollback(
    paths: &Paths,
    daemon_id: DaemonId,
    plan: &UpgradePlan,
    previous_daemon: &Path,
    old_status: Option<&crate::runtime::RuntimeStatus>,
) -> DaemonResult<()> {
    if plan.update_daemon && previous_daemon.is_file() {
        copy_executable(previous_daemon, &paths.binary)?;
        // The bundle is swapped back in one step, so the job never names a missing file.
        #[cfg(target_os = "macos")]
        crate::host_bundle::install_daemon(paths, previous_daemon)?;
    }
    // A failed launchd replacement may have removed the Daemon registration.
    // Reinstalling it also works for an already registered service and leaves
    // the independently managed Agent and Terminal Hosts running.
    service::install(paths)?;
    wait_until_ready_version(
        paths,
        daemon_id,
        unix_time(),
        old_status.and_then(|status| status.version.as_deref()),
        old_status.and_then(|status| status.build_commit.as_deref()),
        None,
    )
    .await
}

#[cfg(windows)]
fn handoff_windows(
    paths: &Paths,
    daemon_id: DaemonId,
    manifest: &BinaryManifest,
    plan: &UpgradePlan,
    staged_binary: &Path,
) -> DaemonResult<UpgradeOutput> {
    // The helper replaces the Daemon unattended, so refuse here, where the caller sees it.
    if plan.update_daemon {
        service::validate_host_supervision()?;
    }
    let handoff_token = uuid::Uuid::now_v7();
    let helper_binary = paths
        .state_dir
        .join("updates")
        .join(format!("stoa-{}-helper.exe", manifest.version));
    copy_executable(staged_binary, &helper_binary)?;
    let request = WindowsApplyRequest {
        expected_version: manifest.version.clone(),
        expected_commit: manifest.commit.clone(),
        previous_version: plan.current.to_string(),
        previous_commit: read_status(&paths.status_file)
            .ok()
            .and_then(|status| status.build_commit),
        daemon_id,
        staged_binary: helper_binary.clone(),
        update_daemon: plan.update_daemon,
        handoff_token,
    };
    let request_path = paths.state_dir.join("pending-upgrade.json");
    atomic_write(&request_path, &serde_json::to_vec_pretty(&request)?, true)?;
    crate::process::command(&helper_binary)
        .args(["daemon", "apply-upgrade", "--request"])
        .arg(&request_path)
        .arg("--wait-pid")
        .arg(std::process::id().to_string())
        .arg("--token")
        .arg(handoff_token.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(UpgradeOutput {
        status: "deferred",
        current_version: plan.current.to_string(),
        target_version: plan.target.to_string(),
        target: plan.target_name.into(),
        daemon: plan.update_daemon,
        detail: Some("Windows update helper will finish after this process exits".into()),
    })
}

#[cfg(windows)]
pub async fn apply_windows(
    request_path: PathBuf,
    wait_pid: u32,
    token: uuid::Uuid,
) -> DaemonResult<()> {
    let request: WindowsApplyRequest = serde_json::from_slice(&fs::read(&request_path)?)?;
    if request.handoff_token != token {
        return Err(DaemonError::installation(
            "Windows update handoff token mismatch",
        ));
    }
    wait_for_windows_process_exit(wait_pid, "previous updater process").await?;
    let paths = Paths::discover()?;
    let _lock = acquire_lock(&paths.state_dir)?;
    let old_status = read_status(&paths.status_file).ok();
    let previous_daemon = paths.binary.with_extension("previous.exe");
    if !paths.terminal_binary.is_file() {
        copy_executable(&request.staged_binary, &paths.terminal_binary)?;
    }
    if !paths.agent_binary.is_file() {
        copy_executable(&request.staged_binary, &paths.agent_binary)?;
    }
    if request.update_daemon {
        copy_executable(&paths.binary, &previous_daemon)?;
    }
    let outcome = async {
        service::prepare_binary_replace()?;
        if let Some(pid) = old_status.as_ref().map(|status| status.pid) {
            wait_for_windows_process_exit(pid, "previous Daemon process").await?;
        }
        if request.update_daemon {
            copy_executable(&request.staged_binary, &paths.binary)?;
        }
        service::install(&paths)?;
        wait_until_ready_version(
            &paths,
            request.daemon_id,
            unix_time(),
            Some(&request.expected_version),
            Some(&request.expected_commit),
            old_status.as_ref().map(|status| status.pid),
        )
        .await
    }
    .await;
    if let Err(error) = outcome {
        if matches!(error, DaemonError::ReadinessPending) {
            return Err(error);
        }
        service::prepare_binary_replace()?;
        if let Some(pid) = old_status.as_ref().map(|status| status.pid) {
            wait_for_windows_process_exit(pid, "Daemon process during rollback").await?;
        }
        if request.update_daemon && previous_daemon.is_file() {
            copy_executable(&previous_daemon, &paths.binary)?;
        }
        service::restart()?;
        wait_until_ready_version(
            &paths,
            request.daemon_id,
            unix_time(),
            Some(&request.previous_version),
            request.previous_commit.as_deref(),
            None,
        )
        .await?;
        return Err(DaemonError::installation(format!(
            "Daemon upgrade failed and was rolled back: {error}"
        )));
    }
    let _ = fs::remove_file(request_path);
    let _ = fs::remove_file(previous_daemon);
    Ok(())
}

#[cfg(not(windows))]
pub async fn apply_windows(
    _request_path: PathBuf,
    _wait_pid: u32,
    _token: uuid::Uuid,
) -> DaemonResult<()> {
    Err(DaemonError::installation(
        "apply-upgrade is only available on Windows",
    ))
}

#[cfg(windows)]
async fn wait_for_windows_process_exit(pid: u32, description: &str) -> DaemonResult<()> {
    for _ in 0..300 {
        if !windows_process_exists(pid) {
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    Err(DaemonError::installation(format!(
        "timed out waiting for {description} (PID {pid}) to exit"
    )))
}

#[cfg(windows)]
fn windows_process_exists(pid: u32) -> bool {
    crate::process::command("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .is_some_and(|output| String::from_utf8_lossy(&output.stdout).contains(&pid.to_string()))
}

pub(crate) fn copy_executable(source: &Path, destination: &Path) -> DaemonResult<()> {
    let bytes = read_bounded(source, MAX_BINARY_BYTES)?;
    atomic_write(destination, &bytes, false)?;
    set_executable(destination)
}

fn set_executable(path: &Path) -> DaemonResult<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    }
    #[cfg(windows)]
    let _ = path;
    Ok(())
}

fn print_output(output: &UpgradeOutput, json: bool) -> DaemonResult<()> {
    let result = write_output(&mut io::stdout().lock(), output, json);
    match result {
        Err(DaemonError::Io(error)) if error.kind() == io::ErrorKind::BrokenPipe => Ok(()),
        result => result,
    }
}

fn write_output(writer: &mut impl Write, output: &UpgradeOutput, json: bool) -> DaemonResult<()> {
    if json {
        writeln!(writer, "{}", serde_json::to_string(output)?)?;
        return Ok(());
    }
    writeln!(writer, "Current Daemon: {}", output.current_version)?;
    writeln!(writer, "Target Daemon:  {}", output.target_version)?;
    writeln!(writer, "Target:         {}", output.target)?;
    let daemon = if output.daemon {
        "upgrade required"
    } else {
        "current"
    };
    writeln!(writer, "Daemon:         {daemon}")?;
    writeln!(
        writer,
        "Result:         {}",
        output.detail.as_deref().unwrap_or(output.status)
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAC: ReleaseTarget = ReleaseTarget {
        triple: "aarch64-apple-darwin",
        label: "macos-arm64",
        platform: stoa_protocol::ReleasePlatform::MacosArm64,
        executable: "stoa",
    };
    const WINDOWS: ReleaseTarget = ReleaseTarget {
        triple: "x86_64-pc-windows-msvc",
        label: "windows-x64",
        platform: stoa_protocol::ReleasePlatform::WindowsX64,
        executable: "stoa.exe",
    };

    fn offered(
        product: stoa_protocol::ReleaseProduct,
        target: ReleaseTarget,
    ) -> stoa_protocol::ReleaseDownload {
        let version = Version::new(0, 2, 291);
        stoa_protocol::ReleaseDownload {
            product,
            platform: target.platform,
            version: version.to_string(),
            name: target.archive(&version),
            size: 1,
            sha256: "a".repeat(64),
            url: format!("https://stoa.example/downloads/daemon/{}", target.label),
            update: None,
            manifest: None,
        }
    }

    #[test]
    fn upgrades_take_the_servers_daemon_for_this_platform() {
        let releases = stoa_protocol::Releases {
            checked_at: Some(1),
            downloads: vec![
                offered(stoa_protocol::ReleaseProduct::Desktop, WINDOWS),
                offered(stoa_protocol::ReleaseProduct::Daemon, MAC),
                offered(stoa_protocol::ReleaseProduct::Daemon, WINDOWS),
            ],
        };
        let chosen = choose_release(releases.clone(), WINDOWS).unwrap();
        assert_eq!(chosen.product, stoa_protocol::ReleaseProduct::Daemon);
        assert_eq!(chosen.platform, stoa_protocol::ReleasePlatform::WindowsX64);
        let without = stoa_protocol::Releases {
            downloads: vec![offered(stoa_protocol::ReleaseProduct::Daemon, MAC)],
            ..releases
        };
        assert!(choose_release(without, WINDOWS).is_err());
    }

    #[test]
    fn a_download_this_daemon_does_not_know_leaves_out_only_itself() {
        let known =
            serde_json::to_value(offered(stoa_protocol::ReleaseProduct::Daemon, WINDOWS)).unwrap();
        let mut later = known.clone();
        later["platform"] = "freebsd-x64".into();
        let list = serde_json::json!({"checkedAt": 1, "downloads": [later, known]});
        let releases = listed_releases(&list).unwrap();
        assert_eq!(releases.downloads.len(), 1);
        assert!(choose_release(releases, WINDOWS).is_ok());
        assert!(listed_releases(&serde_json::json!({})).is_err());
    }

    #[test]
    fn a_manifest_not_signed_by_the_release_key_is_refused() {
        let text = br#"{"schemaVersion":1}"#;
        let forged = STANDARD.encode([7u8; 64]);
        assert!(verify_manifest_signature(text, forged.as_bytes()).is_err());
        assert!(verify_manifest_signature(text, b"not base64!").is_err());
    }

    #[test]
    fn binary_manifest_binds_the_commit_platform_and_archive_name() {
        let version = Version::new(0, 2, 207);
        let tag = "daemon-v0.2.207";
        let mut manifest = BinaryManifest {
            schema_version: 1,
            version: version.to_string(),
            tag: tag.into(),
            commit: "a".repeat(40),
            target: WINDOWS.triple.into(),
            binary: ReleaseAsset {
                asset: WINDOWS.archive(&version),
                size: 1,
                sha256: "a".repeat(64),
            },
        };
        validate_manifest(&manifest, tag, &version, WINDOWS).unwrap();
        assert!(validate_manifest(&manifest, tag, &version, MAC).is_err());
        assert!(validate_manifest(&manifest, "daemon-v0.2.208", &version, WINDOWS).is_err());
        manifest.binary.asset = "../binary.tar.gz".into();
        assert!(validate_manifest(&manifest, tag, &version, WINDOWS).is_err());
    }

    #[test]
    fn a_prerelease_upgrades_to_its_release_and_from_the_release_before_it() {
        let plan = |target: &str, current: &str| {
            plan_upgrade(
                Version::parse(target).unwrap(),
                MAC,
                &UpgradeOptions::default(),
                Version::parse(current).unwrap(),
            )
            .map(|plan| plan.update_daemon)
        };
        assert!(plan("0.2.401-alpha.1", "0.2.400").unwrap());
        assert!(plan("0.2.401-alpha.10", "0.2.401-alpha.9").unwrap());
        assert!(plan("0.2.401", "0.2.401-alpha.2").unwrap());
        assert!(plan("0.2.400", "0.2.401-alpha.1").is_err());
        assert!(plan("0.2.401-alpha.1", "0.2.401").is_err());
    }

    #[test]
    fn staging_cleanup_leaves_other_update_files_and_recovers_abandoned_downloads() {
        let root = std::env::temp_dir().join(format!("stoa-staging-test-{}", uuid::Uuid::now_v7()));
        for name in ["download-42", "download-invalid", "build-cache"] {
            fs::create_dir_all(root.join(name)).unwrap();
        }
        fs::write(root.join("stoa-1.2.3-helper.exe"), b"helper").unwrap();
        reap_staging(&root, STALE_STAGING_AGE).unwrap();
        assert!(root.join("download-42").is_dir());
        reap_staging(&root, std::time::Duration::ZERO).unwrap();
        assert!(!root.join("download-42").exists());
        assert!(root.join("download-invalid").is_dir());
        assert!(root.join("build-cache").is_dir());
        assert!(root.join("stoa-1.2.3-helper.exe").is_file());

        let stage = root.join("download-43");
        fs::create_dir(&stage).unwrap();
        drop(Staging(stage.clone()));
        assert!(!stage.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn embedded_release_key_verifies_the_release_signer() {
        verify_manifest_signature(
            b"stoa release signature test\n",
            b"aaoaRrarWeesFvjsH/9GV/05FaaSkhyWrEQXLwv3VHuDFvpcKlC9fdTiUu1nCcGv09yZN5DJPd0f4saSecLvAA==\n",
        )
        .unwrap();
    }

    fn archive_fixture(entries: &[(&str, &[u8], tar::EntryType)]) -> PathBuf {
        let root = std::env::temp_dir().join(format!("stoa-binary-test-{}", uuid::Uuid::now_v7()));
        fs::create_dir(&root).unwrap();
        let encoder = flate2::write::GzEncoder::new(
            File::create(root.join("binary.tar.gz")).unwrap(),
            flate2::Compression::fast(),
        );
        let mut builder = tar::Builder::new(encoder);
        for (name, bytes, kind) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_path(name).unwrap();
            header.set_entry_type(*kind);
            header.set_size(bytes.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append(&header, *bytes).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap();
        root
    }

    #[test]
    fn archive_accepts_one_regular_executable_with_the_platform_name() {
        let fixture = archive_fixture(&[("stoa.exe", b"binary", tar::EntryType::Regular)]);
        let archive = fixture.join("binary.tar.gz");
        let mut description = ReleaseAsset {
            asset: "unused".into(),
            size: fs::metadata(&archive).unwrap().len(),
            sha256: sha256_file(&archive).unwrap(),
        };
        verify_asset(&archive, &description).unwrap();
        description.sha256 = "0".repeat(64);
        assert!(verify_asset(&archive, &description).is_err());

        let executable = fixture.join("built-stoa.exe");
        assert!(extract_binary(&archive, &executable, "stoa").is_err());
        extract_binary(&archive, &executable, "stoa.exe").unwrap();
        assert_eq!(fs::read(executable).unwrap(), b"binary");
        fs::remove_dir_all(fixture).unwrap();

        let fixture = archive_fixture(&[
            ("stoa", b"binary", tar::EntryType::Regular),
            ("extra", b"extra", tar::EntryType::Regular),
        ]);
        assert!(
            extract_binary(
                &fixture.join("binary.tar.gz"),
                &fixture.join("binary"),
                "stoa"
            )
            .is_err()
        );
        fs::remove_dir_all(fixture).unwrap();
    }
}
