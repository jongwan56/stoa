//! The newest release downloads. `GET /api/releases` lists them and
//! `GET /downloads/{product}/{platform}` serves each, both without a session. They come from the
//! files the release collector keeps beside its metadata, or, on a Server that keeps none, from
//! the list of the Server `STOA_RELEASES_URL` names, whose URLs the list keeps. That list also
//! names the newest Daemon and Android releases of such a Server, which the collector's
//! `daemon.json` and `android.json` name on a Server that keeps files (`ReleaseMirror::latest`).
//!
//! A Daemon download carries its release's signed manifest, which an installed Daemon checks with
//! its own key before it upgrades to the file.
//!
//! A Desktop download may carry its signed update package. The installed app's updater asks
//! `GET /api/releases/desktop/{platform}/update?current=<version>` and downloads the package from
//! `GET /downloads/desktop/{platform}/update`.

use std::{
    sync::{Arc, RwLock},
    time::{Duration, Instant},
};

use axum::{
    Json,
    body::Body,
    extract::{Path, Query, Request, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
};
use serde::Deserialize;
use stoa_protocol::{
    DesktopUpdate, ReleaseDownload, ReleasePlatform, ReleaseProduct, ReleaseUpdate, ReleaseVersion,
    Releases, SignedManifest,
};
use tower::ServiceExt;
use tower_http::services::ServeFile;
use url::Url;

use crate::{AppError, AppState};

/// How often a mirroring Server reads the other Server's list; the collector checks every two
/// minutes.
const MIRROR_INTERVAL: Duration = Duration::from_secs(120);
/// A mirrored list older than this is no longer offered.
const MIRROR_FRESH: Duration = Duration::from_secs(15 * 60);

/// What the release collector writes as `downloads.json`: eight downloads, five of them with a
/// manifest of at most `MANIFEST_BYTES`, fit well within this.
const INDEX_BYTES: u64 = 64 * 1024;
/// The longest Daemon manifest offered; a release's is about half a kilobyte.
const MANIFEST_BYTES: usize = 2 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Index {
    checked_at: u64,
    /// Each read on its own, so a download of a product or platform this Server does not know
    /// leaves out only itself.
    downloads: Vec<serde_json::Value>,
}

/// The collector's index with the downloads this Server knows and finds well formed.
struct KnownIndex {
    checked_at: u64,
    downloads: Vec<IndexEntry>,
}

#[derive(Deserialize)]
struct IndexEntry {
    product: ReleaseProduct,
    platform: ReleasePlatform,
    version: String,
    name: String,
    size: u64,
    sha256: String,
    #[serde(default)]
    update: Option<IndexUpdate>,
    #[serde(default)]
    manifest: Option<SignedManifest>,
}

/// The update package the collector kept for a Desktop download, from the same release.
#[derive(Deserialize)]
struct IndexUpdate {
    name: String,
    sha256: String,
    signature: String,
}

/// A file name of the collector's own, which never leaves the downloads directory.
fn valid_file(name: &str, sha256: &str) -> bool {
    name.starts_with("stoa-")
        && !name.contains("..")
        && name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b".-".contains(&byte))
        && valid_sha256(sha256)
}

fn valid_sha256(sha256: &str) -> bool {
    sha256.len() == 64 && sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// The base64 text of a `.sig` file, which is a few hundred bytes.
fn valid_signature(signature: &str) -> bool {
    (1..=4096).contains(&signature.len())
        && signature
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"+/=".contains(&byte))
}

/// First Daemon for control protocol 4 and first client shells for native bridge 2.
pub(crate) fn supports_current_protocol(product: ReleaseProduct, version: &str) -> bool {
    let minimum = match product {
        ReleaseProduct::Daemon => semver::Version::new(0, 2, 320),
        ReleaseProduct::Desktop => semver::Version::new(0, 2, 83),
        ReleaseProduct::Android => semver::Version::new(0, 2, 40),
    };
    semver::Version::parse(version).is_ok_and(|version| version >= minimum)
}

impl IndexEntry {
    fn valid(&self) -> bool {
        valid_file(&self.name, &self.sha256)
            && supports_current_protocol(self.product, &self.version)
    }
}

impl IndexUpdate {
    fn valid(&self) -> bool {
        valid_file(&self.name, &self.sha256) && valid_signature(&self.signature)
    }
}

/// A manifest of the size a release signs, with what can be an Ed25519 signature (64 bytes in
/// padded base64). Checking it is the installed Daemon's, with its own key.
fn valid_manifest(manifest: &SignedManifest) -> bool {
    // 64 bytes are 86 base64 characters and `==`.
    (1..=MANIFEST_BYTES).contains(&manifest.text.len())
        && manifest.signature.len() == 88
        && manifest.signature.ends_with("==")
        && manifest.signature[..86]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"+/".contains(&byte))
}

/// Whether this Server keeps release files of its own, rather than mirroring another's list.
pub(crate) async fn keeps_files(state: &AppState) -> bool {
    local_index(state).await.is_some()
}

async fn local_index(state: &AppState) -> Option<KnownIndex> {
    let read: Index = crate::versions::read_limited(
        &state.config.release_dir.join("downloads.json"),
        INDEX_BYTES,
    )
    .await?;
    let mut index = KnownIndex {
        checked_at: read.checked_at,
        downloads: read
            .downloads
            .into_iter()
            .filter_map(|entry| serde_json::from_value::<IndexEntry>(entry).ok())
            .collect(),
    };
    index.downloads.retain(IndexEntry::valid);
    for entry in &mut index.downloads {
        // Only Desktop apps update themselves; a malformed package leaves the download.
        if entry.product != ReleaseProduct::Desktop
            || !entry.update.as_ref().is_some_and(IndexUpdate::valid)
        {
            entry.update = None;
        }
        // Only a Daemon download carries a manifest; a malformed one leaves the download.
        if entry.product != ReleaseProduct::Daemon
            || !entry.manifest.as_ref().is_some_and(valid_manifest)
        {
            entry.manifest = None;
        }
    }
    Some(index)
}

fn product_name(product: ReleaseProduct) -> &'static str {
    match product {
        ReleaseProduct::Daemon => "daemon",
        ReleaseProduct::Desktop => "desktop",
        ReleaseProduct::Android => "android",
    }
}

fn platform_name(platform: ReleasePlatform) -> &'static str {
    match platform {
        ReleasePlatform::MacosArm64 => "macos-arm64",
        ReleasePlatform::MacosX64 => "macos-x64",
        ReleasePlatform::LinuxArm64 => "linux-arm64",
        ReleasePlatform::LinuxX64 => "linux-x64",
        ReleasePlatform::WindowsX64 => "windows-x64",
        ReleasePlatform::Android => "android",
    }
}

fn download_url(state: &AppState, product: ReleaseProduct, platform: ReleasePlatform) -> String {
    state
        .config
        .public_url
        .join(&format!(
            "downloads/{}/{}",
            product_name(product),
            platform_name(platform)
        ))
        .map(String::from)
        .unwrap_or_default()
}

fn update_url(state: &AppState, product: ReleaseProduct, platform: ReleasePlatform) -> String {
    format!("{}/update", download_url(state, product, platform))
}

/// The local list, or the mirrored one on a Server that keeps no files.
async fn releases(state: &AppState) -> Releases {
    if let Some(index) = local_index(state).await {
        return Releases {
            checked_at: Some(index.checked_at),
            downloads: index
                .downloads
                .into_iter()
                .map(|entry| ReleaseDownload {
                    url: download_url(state, entry.product, entry.platform),
                    update: entry.update.map(|update| ReleaseUpdate {
                        url: update_url(state, entry.product, entry.platform),
                        signature: update.signature,
                    }),
                    manifest: entry.manifest,
                    product: entry.product,
                    platform: entry.platform,
                    version: entry.version,
                    name: entry.name,
                    size: entry.size,
                    sha256: entry.sha256,
                })
                .collect(),
        };
    }
    state.release_mirror.current().unwrap_or(Releases {
        checked_at: None,
        downloads: Vec::new(),
    })
}

pub async fn list(State(state): State<AppState>) -> Json<Releases> {
    Json(releases(&state).await)
}

#[derive(Deserialize)]
pub struct UpdateQuery {
    current: String,
}

/// The update an installed Desktop app of `platform` at version `current` should install, in the
/// Tauri updater's dynamic-server form, or `204 No Content` when there is nothing newer.
pub async fn desktop_update(
    State(state): State<AppState>,
    Path(platform): Path<String>,
    Query(query): Query<UpdateQuery>,
) -> Result<Response, AppError> {
    let current = semver::Version::parse(&query.current)
        .map_err(|_| AppError::invalid("current must be a SemVer version"))?;
    if !supports_current_protocol(ReleaseProduct::Desktop, &query.current) {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let newer = releases(&state)
        .await
        .downloads
        .into_iter()
        .find_map(|entry| {
            let update = entry.update?;
            let version = semver::Version::parse(&entry.version).ok()?;
            (entry.product == ReleaseProduct::Desktop
                && platform_name(entry.platform) == platform
                && version > current)
                .then_some(DesktopUpdate {
                    version: entry.version,
                    url: update.url,
                    signature: update.signature,
                })
        });
    Ok(match newer {
        Some(update) => Json(update).into_response(),
        None => StatusCode::NO_CONTENT.into_response(),
    })
}

pub async fn download(
    State(state): State<AppState>,
    Path((product, platform)): Path<(String, String)>,
    request: Request,
) -> Result<Response, AppError> {
    serve(&state, &product, &platform, false, request).await
}

/// The update package of a Desktop download.
pub async fn update_package(
    State(state): State<AppState>,
    Path((product, platform)): Path<(String, String)>,
    request: Request,
) -> Result<Response, AppError> {
    serve(&state, &product, &platform, true, request).await
}

async fn serve(
    state: &AppState,
    product: &str,
    platform: &str,
    update: bool,
    request: Request,
) -> Result<Response, AppError> {
    let wanted = |entry_product: ReleaseProduct, entry_platform: ReleasePlatform| {
        product_name(entry_product) == product && platform_name(entry_platform) == platform
    };
    if let Some(index) = local_index(state).await {
        let entry = index
            .downloads
            .into_iter()
            .find(|entry| wanted(entry.product, entry.platform))
            .ok_or(AppError::NotFound)?;
        let name = if update {
            entry.update.ok_or(AppError::NotFound)?.name
        } else {
            entry.name
        };
        let path = state.config.release_dir.join("downloads").join(&name);
        let mut response = ServeFile::new(path)
            .oneshot(request)
            .await
            .map_err(|error| AppError::internal(format!("release download: {error}")))?
            .map(Body::new);
        if response.status() == StatusCode::NOT_FOUND {
            return Err(AppError::NotFound);
        }
        let disposition = HeaderValue::from_str(&format!("attachment; filename=\"{name}\""))
            .map_err(|error| AppError::internal(format!("release file name: {error}")))?;
        response
            .headers_mut()
            .insert(header::CONTENT_DISPOSITION, disposition);
        return Ok(response);
    }
    let mirrored = state
        .release_mirror
        .current()
        .and_then(|releases| {
            releases
                .downloads
                .into_iter()
                .find(|entry| wanted(entry.product, entry.platform))
        })
        .ok_or(AppError::NotFound)?;
    let url = if update {
        mirrored.update.ok_or(AppError::NotFound)?.url
    } else {
        mirrored.url
    };
    Ok(Redirect::temporary(&url).into_response())
}

/// The release list last read from the Server `STOA_RELEASES_URL` names.
#[derive(Clone)]
pub struct ReleaseMirror {
    list: Arc<RwLock<Option<MirroredList>>>,
    /// Bumped each time a list is stored.
    stored: Arc<tokio::sync::watch::Sender<u64>>,
}

impl Default for ReleaseMirror {
    fn default() -> Self {
        Self {
            list: Arc::default(),
            stored: Arc::new(tokio::sync::watch::channel(0).0),
        }
    }
}

struct MirroredList {
    fetched: Instant,
    releases: Releases,
}

impl ReleaseMirror {
    pub fn current(&self) -> Option<Releases> {
        self.read(|list| list.releases.clone())
    }

    /// The newest release of `product` the list offers, read as the release collector writes it
    /// beside the files it keeps: the version every platform of the product offers, as of when
    /// the mirrored Server last checked its files, so that its stale list stays stale here.
    pub(crate) fn latest(&self, product: ReleaseProduct) -> Option<ReleaseVersion> {
        self.read(|list| {
            Some(ReleaseVersion {
                version: offered_version(&list.releases, product),
                checked_at: list.releases.checked_at?,
            })
        })
        .flatten()
    }

    /// Wakes each time a list is stored.
    pub(crate) fn watch(&self) -> tokio::sync::watch::Receiver<u64> {
        self.stored.subscribe()
    }

    /// When the list read last stops counting, unless another is read first.
    pub(crate) fn fresh_until(&self) -> Option<Instant> {
        self.read(|list| list.fetched + MIRROR_FRESH)
    }

    fn read<T>(&self, view: impl FnOnce(&MirroredList) -> T) -> Option<T> {
        let guard = self
            .list
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .as_ref()
            .filter(|list| list.fetched.elapsed() < MIRROR_FRESH)
            .map(view)
    }

    fn store(&self, releases: Releases) {
        *self
            .list
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(MirroredList {
            fetched: Instant::now(),
            releases,
        });
        self.stored.send_modify(|stored| *stored += 1);
    }
}

/// The version `releases` offers of `product` on every platform the release collector keeps for
/// it. A Daemon counts only with its signed manifest, without which no Daemon upgrades to it.
fn offered_version(releases: &Releases, product: ReleaseProduct) -> Option<String> {
    let platforms: &[ReleasePlatform] = match product {
        ReleaseProduct::Daemon => &[
            ReleasePlatform::MacosArm64,
            ReleasePlatform::MacosX64,
            ReleasePlatform::LinuxArm64,
            ReleasePlatform::LinuxX64,
            ReleasePlatform::WindowsX64,
        ],
        ReleaseProduct::Desktop => &[ReleasePlatform::MacosArm64, ReleasePlatform::WindowsX64],
        ReleaseProduct::Android => &[ReleasePlatform::Android],
    };
    let mut versions = platforms.iter().map(|&platform| {
        releases
            .downloads
            .iter()
            .find(|entry| {
                entry.product == product
                    && entry.platform == platform
                    && (product != ReleaseProduct::Daemon || entry.manifest.is_some())
            })
            .map(|entry| entry.version.as_str())
    });
    let first = versions.next()??;
    versions
        .all(|version| version == Some(first))
        .then(|| first.to_owned())
}

/// Keeps only downloads served from `endpoint`'s own origin over HTTPS, or HTTP on localhost, of
/// stable versions: a mirroring Server offers only releases, whatever versions the other Server
/// lists.
fn mirrored(endpoint: &Url, mut releases: Releases) -> Releases {
    let origin = endpoint.origin();
    let same_origin = |url: &str| Url::parse(url).is_ok_and(|url| url.origin() == origin);
    releases.downloads.retain(|entry| {
        same_origin(&entry.url)
            && entry.sha256.len() == 64
            && semver::Version::parse(&entry.version).is_ok_and(|version| version.pre.is_empty())
            && supports_current_protocol(entry.product, &entry.version)
    });
    for entry in &mut releases.downloads {
        if !entry.update.as_ref().is_some_and(|update| {
            entry.product == ReleaseProduct::Desktop
                && same_origin(&update.url)
                && valid_signature(&update.signature)
        }) {
            entry.update = None;
        }
        if entry.product != ReleaseProduct::Daemon
            || !entry.manifest.as_ref().is_some_and(valid_manifest)
        {
            entry.manifest = None;
        }
    }
    releases
}

/// The other Server's list with the downloads this Server knows: one of a product or platform
/// it does not know leaves out only itself. A body that is no list at all is none.
fn known_releases(list: &serde_json::Value) -> Option<Releases> {
    Some(Releases {
        checked_at: list["checkedAt"].as_u64(),
        downloads: list["downloads"]
            .as_array()?
            .iter()
            .filter_map(|entry| serde_json::from_value(entry.clone()).ok())
            .collect(),
    })
}

/// Wakes when the release collector changes the files beside the downloads this Server keeps.
/// Without the directory there is nothing to watch, and the Server reads the mirrored list.
pub(crate) struct ReleaseFiles {
    _watcher: Option<notify::RecommendedWatcher>,
    changes: tokio::sync::watch::Receiver<u64>,
}

impl ReleaseFiles {
    pub(crate) fn watch(dir: &std::path::Path) -> Self {
        use notify::Watcher;
        let (sender, changes) = tokio::sync::watch::channel(0);
        let watcher = dir.is_dir().then(|| {
            let mut watcher =
                notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                    // Reading the files, as the Server itself does, changes nothing. A watch
                    // error may have lost events, so it reads them again.
                    if event.map_or(true, |event| !event.kind.is_access()) {
                        sender.send_modify(|change| *change += 1);
                    }
                })
                .expect("a file watcher starts");
            watcher
                .watch(dir, notify::RecursiveMode::NonRecursive)
                .expect("the release directory can be watched");
            watcher
        });
        Self {
            _watcher: watcher,
            changes,
        }
    }

    pub(crate) async fn changed(&mut self) {
        if self.changes.changed().await.is_err() {
            // No watcher: nothing beside this Server writes releases.
            std::future::pending::<()>().await;
        }
    }
}

pub fn spawn_mirror(endpoint: Url, mirror: ReleaseMirror) {
    tokio::spawn(async move {
        let client = match reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
        {
            Ok(client) => client,
            Err(error) => {
                tracing::warn!(%error, "Release mirror client could not start");
                return;
            }
        };
        let mut interval = tokio::time::interval(MIRROR_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let result = async {
                client
                    .get(endpoint.clone())
                    .send()
                    .await?
                    .error_for_status()?
                    .json::<serde_json::Value>()
                    .await
            }
            .await;
            // A body that is no list keeps the last one, as a failed read does.
            match result.as_ref().map(known_releases) {
                Ok(Some(releases)) => mirror.store(mirrored(&endpoint, releases)),
                Ok(None) => {
                    tracing::warn!(endpoint = %endpoint, "Release list was malformed")
                }
                Err(error) => {
                    tracing::warn!(%error, endpoint = %endpoint, "Release list could not be read")
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Request as HttpRequest;

    const SHA: &str = "3e3c9ed53b28baef3894dc5f92ded426c630772870b322500c82a09b6d97b60f";

    async fn state_with(dir: &std::path::Path, mirror: Option<Releases>) -> AppState {
        let state = AppState::new(
            crate::tests::harness::database().await,
            crate::config::ValidatedConfig {
                release_dir: dir.into(),
                ..crate::tests::harness::config()
            },
        );
        if let Some(releases) = mirror {
            state.release_mirror.store(releases);
        }
        state
    }

    async fn get(state: &AppState, path: &str) -> Response {
        crate::router(state.clone())
            .oneshot(HttpRequest::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap()
    }

    fn temp_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("stoa-releases-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(dir.join("downloads")).unwrap();
        dir
    }

    #[tokio::test]
    async fn local_files_are_listed_and_served_without_a_session() {
        let dir = temp_dir();
        std::fs::write(
            dir.join("downloads/stoa-desktop-0.2.83-windows-x64.exe"),
            b"MZ",
        )
        .unwrap();
        std::fs::write(dir.join("downloads/stoa-android-0.2.39.apk"), b"PK").unwrap();
        std::fs::write(
            dir.join("downloads.json"),
            serde_json::json!({"checkedAt": 1_800_000_000, "downloads": [
                {"product":"desktop","platform":"windows-x64","version":"0.2.83",
                 "name":"stoa-desktop-0.2.83-windows-x64.exe","size":2,"sha256":SHA},
                {"product":"android","platform":"android","version":"0.2.39",
                 "name":"stoa-android-0.2.39.apk","size":2,"sha256":SHA},
                {"product":"android","platform":"android","version":"0.2.40",
                 "name":"../stoa.db","size":2,"sha256":SHA}
            ]})
            .to_string(),
        )
        .unwrap();
        let state = state_with(&dir, None).await;

        let response = get(&state, "/api/releases").await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), 1 << 16)
            .await
            .unwrap();
        let releases: Releases = serde_json::from_slice(&body).unwrap();
        assert_eq!(releases.checked_at, Some(1_800_000_000));
        assert_eq!(
            releases.downloads.len(),
            1,
            "a name outside the directory is dropped"
        );
        assert_eq!(
            releases.downloads[0].url,
            format!(
                "{}downloads/desktop/windows-x64",
                crate::tests::harness::config().public_url
            )
        );

        let response = get(&state, "/downloads/desktop/windows-x64").await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_DISPOSITION],
            "attachment; filename=\"stoa-desktop-0.2.83-windows-x64.exe\""
        );
        let body = axum::body::to_bytes(response.into_body(), 1 << 16)
            .await
            .unwrap();
        assert_eq!(&body[..], b"MZ");

        assert_eq!(
            get(&state, "/downloads/android/android").await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            get(&state, "/downloads/desktop/macos-arm64").await.status(),
            StatusCode::NOT_FOUND
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_daemon_download_carries_its_signed_manifest_and_only_it_does() {
        let dir = temp_dir();
        for name in [
            "stoa-daemon-0.2.320-linux-x64.tar.gz",
            "stoa-desktop-0.2.84-windows-x64.exe",
        ] {
            std::fs::write(dir.join("downloads").join(name), b"x").unwrap();
        }
        // An Ed25519 signature: 64 bytes in padded base64.
        let signature = format!("{}==", "A".repeat(86));
        let manifest = serde_json::json!({"text":"{\"schemaVersion\":1}","signature":signature});
        std::fs::write(
            dir.join("downloads.json"),
            serde_json::json!({"checkedAt": 1_800_000_000, "downloads": [
                {"product":"daemon","platform":"linux-x64","version":"0.2.320",
                 "name":"stoa-daemon-0.2.320-linux-x64.tar.gz","size":1,"sha256":SHA,
                 "manifest":manifest},
                {"product":"desktop","platform":"windows-x64","version":"0.2.84",
                 "name":"stoa-desktop-0.2.84-windows-x64.exe","size":1,"sha256":SHA,
                 "manifest":manifest},
                // A platform a later collector adds leaves out only itself.
                {"product":"daemon","platform":"freebsd-x64","version":"0.2.320",
                 "name":"stoa-daemon-0.2.320-freebsd-x64.tar.gz","size":1,"sha256":SHA}
            ]})
            .to_string(),
        )
        .unwrap();
        let state = state_with(&dir, None).await;
        let listed = releases(&state).await;
        let daemon = &listed.downloads[0];
        assert_eq!(daemon.platform, ReleasePlatform::LinuxX64);
        assert_eq!(
            daemon
                .manifest
                .as_ref()
                .map(|manifest| manifest.text.as_str()),
            Some("{\"schemaVersion\":1}")
        );
        assert!(listed.downloads[1].manifest.is_none());
        assert_eq!(listed.downloads.len(), 2);
        assert_eq!(
            get(&state, "/downloads/daemon/linux-x64").await.status(),
            StatusCode::OK
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_server_without_files_lists_and_redirects_to_its_mirror() {
        let central = Url::parse("https://central.example/api/releases").unwrap();
        let versioned = |version: &str, url: &str| ReleaseDownload {
            product: ReleaseProduct::Android,
            platform: ReleasePlatform::Android,
            version: version.into(),
            name: format!("stoa-android-{version}.apk"),
            size: 2,
            sha256: SHA.into(),
            url: url.into(),
            update: None,
            manifest: None,
        };
        let entry = |url: &str| versioned("0.2.40", url);
        let releases = mirrored(
            &central,
            Releases {
                checked_at: Some(1),
                downloads: vec![
                    entry("https://central.example/downloads/android/android"),
                    entry("https://elsewhere.example/downloads/android/android"),
                    // A version with a prerelease part, which a mirror never offers.
                    versioned(
                        "0.2.41-alpha.1",
                        "https://central.example/downloads/android/android",
                    ),
                ],
            },
        );
        assert_eq!(
            releases.downloads,
            [entry("https://central.example/downloads/android/android")],
            "only the central origin's URLs of stable versions stay"
        );

        let dir = temp_dir();
        let state = state_with(&dir, Some(releases.clone())).await;
        let response = get(&state, "/api/releases").await;
        let body = axum::body::to_bytes(response.into_body(), 1 << 16)
            .await
            .unwrap();
        assert_eq!(serde_json::from_slice::<Releases>(&body).unwrap(), releases);
        let response = get(&state, "/downloads/android/android").await;
        assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(
            response.headers()[header::LOCATION],
            "https://central.example/downloads/android/android"
        );

        let empty = state_with(&dir, None).await;
        let body = axum::body::to_bytes(get(&empty, "/api/releases").await.into_body(), 1 << 16)
            .await
            .unwrap();
        let releases: Releases = serde_json::from_slice(&body).unwrap();
        assert_eq!(releases.checked_at, None);
        assert!(releases.downloads.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_mirroring_server_takes_its_latest_releases_from_the_mirrored_list() {
        let signature = format!("{}==", "A".repeat(86));
        let download = |product, platform, version: &str| ReleaseDownload {
            product,
            platform,
            version: version.into(),
            name: format!("stoa-{version}"),
            size: 1,
            sha256: SHA.into(),
            url: "https://central.example/downloads/x".into(),
            update: None,
            manifest: (product == ReleaseProduct::Daemon).then(|| SignedManifest {
                text: "{}".into(),
                signature: signature.clone(),
            }),
        };
        let daemons = [
            ReleasePlatform::MacosArm64,
            ReleasePlatform::MacosX64,
            ReleasePlatform::LinuxArm64,
            ReleasePlatform::LinuxX64,
            ReleasePlatform::WindowsX64,
        ];
        let mut downloads = daemons
            .iter()
            .map(|&platform| download(ReleaseProduct::Daemon, platform, "0.2.400"))
            .collect::<Vec<_>>();
        downloads.push(download(
            ReleaseProduct::Android,
            ReleasePlatform::Android,
            "0.2.50",
        ));
        let checked_at = crate::hub::unix_time() - 60;
        let list = Releases {
            checked_at: Some(checked_at),
            downloads,
        };
        let dir = temp_dir();
        let state = state_with(&dir, Some(list.clone())).await;
        let daemon = crate::versions::latest_daemon_release(&state)
            .await
            .unwrap();
        assert_eq!(daemon.version.as_deref(), Some("0.2.400"));
        assert_eq!(
            daemon.checked_at, checked_at,
            "as of the mirrored Server's check, not this Server's reading"
        );

        // A list its Server stopped checking stays stale however recently it was read.
        let mut stale = list.clone();
        stale.checked_at = Some(crate::hub::unix_time() - 600);
        state.release_mirror.store(stale);
        assert!(
            crate::versions::latest_daemon_release(&state)
                .await
                .is_none()
        );
        state.release_mirror.store(list.clone());
        assert_eq!(
            state
                .release_mirror
                .latest(ReleaseProduct::Android)
                .and_then(|release| release.version)
                .as_deref(),
            Some("0.2.50")
        );

        // As the collector does, no Daemon release until every platform offers it, with its
        // manifest.
        let mut partial = list.clone();
        partial.downloads[4].version = "0.2.399".into();
        state.release_mirror.store(partial);
        assert_eq!(
            state
                .release_mirror
                .latest(ReleaseProduct::Daemon)
                .unwrap()
                .version,
            None
        );
        assert!(
            crate::versions::latest_daemon_release(&state)
                .await
                .is_none()
        );
        let mut unsigned = list.clone();
        unsigned.downloads[0].manifest = None;
        state.release_mirror.store(unsigned);
        assert!(
            crate::versions::latest_daemon_release(&state)
                .await
                .is_none()
        );

        // A Server that keeps files reads the collector's metadata beside them.
        state.release_mirror.store(list);
        std::fs::write(
            dir.join("downloads.json"),
            serde_json::json!({"checkedAt": 1, "downloads": []}).to_string(),
        )
        .unwrap();
        std::fs::write(
            dir.join("daemon.json"),
            serde_json::json!({"version": "0.2.398", "checkedAt": crate::hub::unix_time()})
                .to_string(),
        )
        .unwrap();
        assert_eq!(
            crate::versions::latest_daemon_release(&state)
                .await
                .and_then(|release| release.version)
                .as_deref(),
            Some("0.2.398")
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    const SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZQo=";

    async fn body_json(response: Response) -> serde_json::Value {
        let body = axum::body::to_bytes(response.into_body(), 1 << 16)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    #[tokio::test]
    async fn a_desktop_update_is_offered_only_to_older_apps_of_its_platform() {
        let dir = temp_dir();
        std::fs::write(
            dir.join("downloads/stoa-desktop-0.2.84-macos-arm64.dmg"),
            b"dmg",
        )
        .unwrap();
        std::fs::write(
            dir.join("downloads/stoa-desktop-0.2.84-macos-arm64.app.tar.gz"),
            b"tgz",
        )
        .unwrap();
        std::fs::write(
            dir.join("downloads/stoa-desktop-0.2.84-windows-x64.exe"),
            b"MZ",
        )
        .unwrap();
        std::fs::write(dir.join("downloads/stoa-android-0.2.40.apk"), b"PK").unwrap();
        let update = |name: &str, signature: &str| serde_json::json!({"name": name, "size": 3, "sha256": SHA, "signature": signature});
        std::fs::write(
            dir.join("downloads.json"),
            serde_json::json!({"checkedAt": 1_800_000_000, "downloads": [
                {"product":"desktop","platform":"macos-arm64","version":"0.2.84",
                 "name":"stoa-desktop-0.2.84-macos-arm64.dmg","size":3,"sha256":SHA,
                 "update": update("stoa-desktop-0.2.84-macos-arm64.app.tar.gz", SIGNATURE)},
                {"product":"desktop","platform":"windows-x64","version":"0.2.84",
                 "name":"stoa-desktop-0.2.84-windows-x64.exe","size":2,"sha256":SHA,
                 "update": update("stoa-desktop-0.2.84-windows-x64.exe", "not a signature!")},
                {"product":"android","platform":"android","version":"0.2.40",
                 "name":"stoa-android-0.2.40.apk","size":2,"sha256":SHA,
                 "update": update("stoa-android-0.2.40.apk", SIGNATURE)}
            ]})
            .to_string(),
        )
        .unwrap();
        let state = state_with(&dir, None).await;
        let public = crate::tests::harness::config().public_url;

        let releases: Releases =
            serde_json::from_value(body_json(get(&state, "/api/releases").await).await).unwrap();
        let updates = releases
            .downloads
            .iter()
            .map(|entry| entry.update.clone())
            .collect::<Vec<_>>();
        assert_eq!(
            updates,
            [
                Some(ReleaseUpdate {
                    url: format!("{public}downloads/desktop/macos-arm64/update"),
                    signature: SIGNATURE.into(),
                }),
                None,
                None
            ],
            "a malformed signature and a package for a non-Desktop app are dropped"
        );

        let response = get(
            &state,
            "/api/releases/desktop/macos-arm64/update?current=0.2.83",
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            body_json(response).await,
            serde_json::json!({
                "version": "0.2.84",
                "url": format!("{public}downloads/desktop/macos-arm64/update"),
                "signature": SIGNATURE,
            })
        );
        // A prerelease of the offered version updates to it.
        assert_eq!(
            get(
                &state,
                "/api/releases/desktop/macos-arm64/update?current=0.2.84-alpha.2"
            )
            .await
            .status(),
            StatusCode::OK
        );
        for current in ["0.2.82", "0.2.84", "0.2.85-alpha.1", "0.3.0"] {
            let path = format!("/api/releases/desktop/macos-arm64/update?current={current}");
            assert_eq!(
                get(&state, &path).await.status(),
                StatusCode::NO_CONTENT,
                "{current} must not install this update"
            );
        }
        assert_eq!(
            get(
                &state,
                "/api/releases/desktop/windows-x64/update?current=0.2.83"
            )
            .await
            .status(),
            StatusCode::NO_CONTENT,
            "a download without a package offers no update"
        );
        assert_eq!(
            get(
                &state,
                "/api/releases/desktop/macos-arm64/update?current=latest"
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );

        let response = get(&state, "/downloads/desktop/macos-arm64/update").await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_DISPOSITION],
            "attachment; filename=\"stoa-desktop-0.2.84-macos-arm64.app.tar.gz\""
        );
        let body = axum::body::to_bytes(response.into_body(), 1 << 16)
            .await
            .unwrap();
        assert_eq!(&body[..], b"tgz");
        assert_eq!(
            get(&state, "/downloads/desktop/windows-x64/update")
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_mirroring_server_offers_the_central_update() {
        let central = Url::parse("https://central.example/api/releases").unwrap();
        let entry = |platform, update_url: &str| ReleaseDownload {
            product: ReleaseProduct::Desktop,
            platform,
            version: "0.2.84".into(),
            name: "stoa-desktop-0.2.84".into(),
            size: 2,
            sha256: SHA.into(),
            url: "https://central.example/downloads/desktop/x".into(),
            update: Some(ReleaseUpdate {
                url: update_url.into(),
                signature: SIGNATURE.into(),
            }),
            manifest: None,
        };
        let previous = ReleaseDownload {
            version: "0.2.82".into(),
            ..entry(
                ReleasePlatform::MacosArm64,
                "https://central.example/downloads/desktop/macos-arm64/update",
            )
        };
        let releases = mirrored(
            &central,
            Releases {
                checked_at: Some(1),
                downloads: vec![
                    previous,
                    entry(
                        ReleasePlatform::MacosArm64,
                        "https://central.example/downloads/desktop/macos-arm64/update",
                    ),
                    entry(
                        ReleasePlatform::WindowsX64,
                        "https://elsewhere.example/stoa-setup.exe",
                    ),
                ],
            },
        );
        assert_eq!(releases.downloads.len(), 2);
        assert!(releases.downloads[0].update.is_some());
        assert_eq!(
            releases.downloads[1].update, None,
            "a package served from another origin is dropped"
        );

        let dir = temp_dir();
        let state = state_with(&dir, Some(releases)).await;
        let response = get(
            &state,
            "/api/releases/desktop/macos-arm64/update?current=0.2.83",
        )
        .await;
        assert_eq!(
            body_json(response).await["url"],
            "https://central.example/downloads/desktop/macos-arm64/update"
        );
        let response = get(&state, "/downloads/desktop/macos-arm64/update").await;
        assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
        assert_eq!(
            response.headers()[header::LOCATION],
            "https://central.example/downloads/desktop/macos-arm64/update"
        );
        assert_eq!(
            get(
                &state,
                "/api/releases/desktop/windows-x64/update?current=0.2.83"
            )
            .await
            .status(),
            StatusCode::NO_CONTENT
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
