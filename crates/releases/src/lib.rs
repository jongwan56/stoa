//! The release collector: it keeps the newest release downloads of a distribution, and the version
//! metadata that names them, in the directory its service Server mounts as
//! `STOA_RELEASE_METADATA_DIR` (`docs/operations/release-collector.md`).
//!
//! It reads the published GitHub releases of the repositories it is given through [`GitHub`],
//! keeps each product's and platform's newest file once its SHA-256 matches the release's
//! `.sha256`, and then writes `downloads.json`, `daemon.json` and `android.json`. A Daemon download
//! is kept only with its release's signed manifest, which the installed Daemon checks with its own
//! key; a Desktop download carries its signed update package once the release has it.

use anyhow::{Context, Result, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

mod github;
#[cfg(feature = "testing")]
pub mod testing;

pub use github::{Client, GitHub};

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
pub fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}
/// Sets the Unix permission bits of `path`; elsewhere nothing.
pub fn set_mode(path: &Path, mode: u32) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
    Ok(())
}
/// Writes `value` as JSON to `path` with `mode`, atomically: readers see the old file or the new
/// one, never part of it.
pub fn write_json(path: &Path, value: &impl Serialize, mode: u32) -> Result<()> {
    let parent = path.parent().context("missing parent directory")?;
    fs::create_dir_all(parent)?;
    let temporary = parent.join(format!(".write-{}", uuid::Uuid::now_v7()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(mode);
    }
    let result = (|| -> Result<()> {
        let mut file = options.open(&temporary)?;
        set_mode(&temporary, mode)?;
        serde_json::to_writer_pretty(&mut file, value)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)?;
        #[cfg(unix)]
        File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}
/// Whether `value` is a GitHub repository name, `owner/name`.
pub fn github_repository(value: &str) -> bool {
    let mut parts = value.split('/');
    let part = |part: Option<&str>| {
        part.is_some_and(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    };
    part(parts.next()) && part(parts.next()) && parts.next().is_none()
}
/// The lowercase hexadecimal SHA-256 of the file at `path`.
pub fn file_sha256(path: &Path) -> Result<String> {
    use sha2::Digest;
    use std::io::Read;
    let mut hasher = sha2::Sha256::new();
    let mut file = File::open(path)?;
    let mut buffer = vec![0; 1 << 20];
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

/// Whether a published release of a repository counts, given its GitHub release object and the
/// version its tag names. Drafts and versions with build metadata never count, whatever this says.
pub type Accepts = fn(release: &Value, version: &semver::Version) -> bool;

/// The releases [`ReleaseSource::stable`] offers: a stable version that GitHub does not mark as a
/// prerelease.
pub fn stable(release: &Value, version: &semver::Version) -> bool {
    release["prerelease"] == false && version.pre.is_empty()
}

/// A repository the collector reads, and which of its published releases count.
#[derive(Debug, Clone)]
pub struct ReleaseSource {
    pub repository: String,
    pub accepts: Accepts,
}
impl ReleaseSource {
    /// The stable releases of `repository`.
    pub fn stable(repository: impl Into<String>) -> Self {
        Self {
            repository: repository.into(),
            accepts: stable,
        }
    }
}
/// Each source's releases as GitHub lists them, in the order of the sources.
pub type Listing = [(ReleaseSource, Vec<Value>)];

/// The published releases of `prefix` in `listed` that their source accepts, with their versions
/// and repositories: never a draft, nor a version with build metadata.
fn offered<'a>(
    listed: &'a Listing,
    prefix: &'a str,
) -> impl Iterator<Item = (semver::Version, &'a str, &'a Value)> + 'a {
    listed.iter().flat_map(move |(source, releases)| {
        releases.iter().filter_map(move |release| {
            if release["draft"] != false {
                return None;
            }
            let tag = release["tag_name"].as_str()?;
            let version = semver::Version::parse(tag.strip_prefix(prefix)?).ok()?;
            (version.build.is_empty() && (source.accepts)(release, &version)).then_some((
                version,
                source.repository.as_str(),
                release,
            ))
        })
    })
}
/// Whether `release` carries every one of `assets`.
fn carries(release: &Value, assets: &[String]) -> bool {
    release["assets"].as_array().is_some_and(|published| {
        assets
            .iter()
            .all(|asset| published.iter().any(|a| a["name"] == asset.as_str()))
    })
}
/// The highest offered release of `prefix` by SemVer precedence with every asset a client needs,
/// with the repository that publishes it; of equal versions, the first source's.
fn latest_release<'a>(
    listed: &'a Listing,
    prefix: &'a str,
    assets: impl Fn(&str) -> Vec<String>,
) -> Option<(semver::Version, &'a str, &'a Value)> {
    let mut latest: Option<(semver::Version, &str, &Value)> = None;
    for (version, repository, release) in offered(listed, prefix) {
        if latest
            .as_ref()
            .is_some_and(|(highest, _, _)| *highest >= version)
        {
            continue;
        }
        if carries(release, &assets(&version.to_string())) {
            latest = Some((version, repository, release));
        }
    }
    latest
}

/// Checks that each source names a GitHub repository, `owner/name`, once.
pub fn check_sources(sources: &[ReleaseSource]) -> Result<()> {
    ensure!(!sources.is_empty(), "name at least one repository");
    for (index, source) in sources.iter().enumerate() {
        ensure!(
            github_repository(&source.repository),
            "repository {:?} must be owner/name",
            source.repository
        );
        ensure!(
            sources[..index]
                .iter()
                .all(|other| other.repository != source.repository),
            "repository {:?} is named twice",
            source.repository
        );
    }
    Ok(())
}

/// Collects the release metadata and downloads of `sources`, the GitHub repositories that publish
/// the releases, into `directory`. Each product and platform offers the highest version any of them
/// publishes. A failed lookup or download keeps the files already collected and fails the run once
/// everything else is settled.
pub async fn sync(github: &impl GitHub, sources: &[ReleaseSource], directory: &Path) -> Result<()> {
    check_sources(sources)?;
    // A list that misses any source's releases would offer older versions than the sources
    // publish, so it counts as a failed lookup.
    let mut listing = Some(vec![]);
    for source in sources {
        match list_releases(github, &source.repository).await {
            Ok(releases) => {
                if let Some(listed) = listing.as_mut() {
                    listed.push((source.clone(), releases));
                }
            }
            Err(error) => {
                eprintln!("{}: {error:#}", source.repository);
                listing = None;
            }
        }
    }
    fs::create_dir_all(directory)?;
    set_mode(directory, 0o755)?;
    let checked_at = now();
    // Without a release list the files already kept stay the newest known.
    let downloads = match &listing {
        Some(listed) => refresh_downloads(github, listed, directory, checked_at).await,
        None => Err(anyhow::anyhow!(
            "the release lookup failed; the files already collected stay"
        )),
    };
    // Each product's version is that of the files the downloads keep, named once they are settled:
    // Daemons upgrade to it and apps install it from there, so a release whose files are still
    // being fetched or failed to verify is never offered. A list without a release of a product,
    // such as that of a release repository that has published none yet, keeps the files already
    // collected and so their version. A failed lookup names no version.
    for product in ["android", "daemon"] {
        let version = listing
            .is_some()
            .then(|| offered_version(directory, product))
            .flatten();
        write_json(
            &directory.join(format!("{product}.json")),
            &json!({"version":version,"checkedAt":checked_at}),
            0o644,
        )?;
    }
    downloads
}

/// The published releases of `repository`. GitHub redirects a renamed repository's old name to it
/// until another repository takes the name; the collector never takes another repository's
/// releases for the one it was given.
async fn list_releases(github: &impl GitHub, repository: &str) -> Result<Vec<Value>> {
    let answered = github.full_name(repository).await?;
    ensure!(
        answered == repository,
        "answers as {answered}; refusing its releases"
    );
    github.releases(repository).await
}

/// The version `downloads.json` in `directory` offers of `product` on every one of its platforms.
fn offered_version(directory: &Path, product: &str) -> Option<String> {
    let listed: Value = read_json(&directory.join("downloads.json")).ok()?;
    let listed = listed["downloads"].as_array()?;
    let mut versions = DOWNLOADS
        .iter()
        .filter(|kind| kind.product == product)
        .map(|kind| {
            let entry = listed
                .iter()
                .find(|e| e["product"] == product && e["platform"] == kind.platform)?;
            entry["version"].as_str()
        });
    let first = versions.next()??;
    versions
        .all(|version| version == Some(first))
        .then(|| first.to_owned())
}

/// A release file the Server offers for download: the newest release of its tag prefix, by SemVer
/// precedence, that the sources offer and that carries the file and its `.sha256`.
struct Download {
    product: &'static str,
    platform: &'static str,
    tag_prefix: &'static str,
    file: fn(&str) -> String,
    /// The package an installed app of this platform updates itself with, kept when the same
    /// release carries it with its `.sha256` and the updater's `.sig`.
    update: Option<fn(&str) -> String>,
    /// For a Daemon: the release's signed manifest of this platform (`<platform>.json` and its
    /// `.sig`), which an installed Daemon checks with its own key before it takes the file.
    manifest: Option<&'static str>,
}
fn daemon_macos(version: &str) -> String {
    format!("stoa-daemon-{version}-macos-arm64.tar.gz")
}
fn daemon_macos_x64(version: &str) -> String {
    format!("stoa-daemon-{version}-macos-x64.tar.gz")
}
fn daemon_linux_arm64(version: &str) -> String {
    format!("stoa-daemon-{version}-linux-arm64.tar.gz")
}
fn daemon_linux_x64(version: &str) -> String {
    format!("stoa-daemon-{version}-linux-x64.tar.gz")
}
fn daemon_windows(version: &str) -> String {
    format!("stoa-daemon-{version}-windows-x64.tar.gz")
}
fn desktop_macos(version: &str) -> String {
    format!("stoa-desktop-{version}-macos-arm64.dmg")
}
fn desktop_macos_update(version: &str) -> String {
    format!("stoa-desktop-{version}-macos-arm64.app.tar.gz")
}
fn desktop_windows(version: &str) -> String {
    format!("stoa-desktop-{version}-windows-x64.exe")
}
fn android_apk(version: &str) -> String {
    format!("stoa-android-{version}.apk")
}
const DOWNLOADS: [Download; 8] = [
    Download {
        product: "daemon",
        platform: "macos-arm64",
        tag_prefix: "daemon-v",
        file: daemon_macos,
        update: None,
        manifest: Some("macos-arm64"),
    },
    Download {
        product: "daemon",
        platform: "macos-x64",
        tag_prefix: "daemon-v",
        file: daemon_macos_x64,
        update: None,
        manifest: Some("macos-x64"),
    },
    Download {
        product: "daemon",
        platform: "linux-arm64",
        tag_prefix: "daemon-v",
        file: daemon_linux_arm64,
        update: None,
        manifest: Some("linux-arm64"),
    },
    Download {
        product: "daemon",
        platform: "linux-x64",
        tag_prefix: "daemon-v",
        file: daemon_linux_x64,
        update: None,
        manifest: Some("linux-x64"),
    },
    Download {
        product: "daemon",
        platform: "windows-x64",
        tag_prefix: "daemon-v",
        file: daemon_windows,
        update: None,
        manifest: Some("windows-x64"),
    },
    Download {
        product: "desktop",
        platform: "macos-arm64",
        tag_prefix: "desktop-v",
        file: desktop_macos,
        update: Some(desktop_macos_update),
        manifest: None,
    },
    Download {
        product: "desktop",
        platform: "windows-x64",
        tag_prefix: "desktop-v",
        file: desktop_windows,
        // The NSIS installer is itself the update package.
        update: Some(desktop_windows),
        manifest: None,
    },
    Download {
        product: "android",
        platform: "android",
        tag_prefix: "android-v",
        file: android_apk,
        update: None,
        manifest: None,
    },
];

/// The newest release version in `listed` that carries this download.
pub fn latest_download(listed: &Listing, product: &str, platform: &str) -> Option<String> {
    let kind = DOWNLOADS
        .iter()
        .find(|kind| kind.product == product && kind.platform == platform)?;
    latest_download_asset(listed, kind).map(|newest| newest.version)
}

/// The newest release of a download, its file and the repository that publishes it.
struct Newest<'a> {
    version: String,
    name: String,
    repository: &'a str,
    release: &'a Value,
}
fn latest_download_asset<'a>(listed: &'a Listing, kind: &Download) -> Option<Newest<'a>> {
    latest_release(listed, kind.tag_prefix, |version| {
        release_assets(kind, version)
    })
    .map(|(version, repository, release)| {
        let version = version.to_string();
        Newest {
            name: (kind.file)(&version),
            version,
            repository,
            release,
        }
    })
}

fn release_assets(kind: &Download, version: &str) -> Vec<String> {
    let file = (kind.file)(version);
    let mut assets = vec![format!("{file}.sha256"), file];
    if let Some(platform) = kind.manifest {
        assets.extend([format!("{platform}.json"), format!("{platform}.json.sig")]);
    }
    assets
}

/// Keeps the newest file of each download in `downloads/` and lists them in `downloads.json`.
/// A file is fetched only when a newer release carries it and kept only once its SHA-256 matches
/// the release's `.sha256`; older files are removed. A failed fetch keeps the previous file.
async fn refresh_downloads(
    github: &impl GitHub,
    listed: &Listing,
    directory: &Path,
    checked_at: u64,
) -> Result<()> {
    let files = directory.join("downloads");
    fs::create_dir_all(&files)?;
    set_mode(&files, 0o755)?;
    let index = directory.join("downloads.json");
    let previous: Vec<Value> = read_json::<Value>(&index)
        .ok()
        .and_then(|value| value["downloads"].as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| {
            entry["name"]
                .as_str()
                .is_some_and(|name| name.starts_with("stoa-"))
        })
        .collect();
    // A file of the same name from another repository is not the file of the release now chosen.
    let kept = |kind: &Download, name: &str, repository: &str| {
        previous.iter().find(|entry| {
            entry["name"] == name
                && entry["repository"] == repository
                && fs::metadata(files.join(name))
                    .is_ok_and(|file| file.is_file() && entry["size"] == file.len())
                && (kind.manifest.is_none() || offered_manifest(&entry["manifest"]))
        })
    };
    let mut downloads = vec![];
    // Each download or update package that could not be fetched, reported once the rest is settled.
    let mut failures = vec![];
    for (done, kind) in DOWNLOADS.iter().enumerate() {
        let same_kind =
            |entry: &&Value| entry["product"] == kind.product && entry["platform"] == kind.platform;
        let entry = match latest_download_asset(listed, kind) {
            Some(newest) => match kept(kind, &newest.name, newest.repository) {
                Some(entry) => Some(entry.clone()),
                None => match fetch_download(github, kind, &newest, &files).await {
                    Ok(entry) => Some(entry),
                    Err(error) => {
                        eprintln!("{}: {error:#}", newest.name);
                        failures.push(newest.name.clone());
                        previous.iter().find(same_kind).cloned()
                    }
                },
            },
            None => previous.iter().find(same_kind).cloned(),
        };
        if let Some(mut entry) = entry.filter(|entry| {
            entry["name"]
                .as_str()
                .is_some_and(|n| files.join(n).is_file())
        }) {
            if let Some(update) = kind.update
                && let Err(failed) =
                    attach_update(github, listed, kind, update, &mut entry, &files).await
            {
                failures.push(failed);
            }
            downloads.push(entry);
        }
        // Listed as each download is settled, so a run cut short keeps what it fetched and the
        // next one starts from there; the downloads still to come stay as they were.
        let later = &DOWNLOADS[done + 1..];
        let mut listed = downloads.clone();
        listed.extend(
            previous
                .iter()
                .filter(|entry| {
                    later.iter().any(|kind| {
                        entry["product"] == kind.product && entry["platform"] == kind.platform
                    })
                })
                .cloned(),
        );
        write_json(
            &index,
            &json!({"checkedAt":checked_at,"downloads":listed}),
            0o644,
        )?;
    }
    // Only the collector's own files go: its staging directory and the release files it named,
    // once no download lists them.
    for item in fs::read_dir(&files)? {
        let item = item?;
        let name = item.file_name();
        let name = name.to_string_lossy();
        let path = item.path();
        if name == STAGING {
            fs::remove_dir_all(path)?;
        } else if item.file_type()?.is_file()
            && managed_file(&name)
            && !downloads.iter().any(|entry| {
                entry["name"] == name.as_ref() || entry["update"]["name"] == name.as_ref()
            })
        {
            fs::remove_file(path)?;
        }
    }
    ensure!(
        failures.is_empty(),
        "could not fetch {}; the files already collected stay",
        failures.join(", ")
    );
    Ok(())
}

/// The directory in `downloads/` each fetch starts empty.
const STAGING: &str = ".staging";

/// Whether `name` is a release file the collector keeps in `downloads/`: one of the
/// `stoa-<product>-<version>…` files of [`DOWNLOADS`].
fn managed_file(name: &str) -> bool {
    ["stoa-daemon-", "stoa-desktop-", "stoa-android-"]
        .iter()
        .any(|prefix| name.starts_with(prefix))
}

/// An empty `.staging` directory in `files` for one fetch.
fn fresh_staging(files: &Path) -> Result<std::path::PathBuf> {
    let staging = files.join(STAGING);
    if staging.exists() {
        fs::remove_dir_all(&staging)?;
    }
    fs::create_dir_all(&staging)?;
    Ok(staging)
}

async fn fetch_download(
    github: &impl GitHub,
    kind: &Download,
    newest: &Newest<'_>,
    files: &Path,
) -> Result<Value> {
    let Newest {
        version,
        name,
        repository,
        release,
    } = newest;
    let staging = fresh_staging(files)?;
    let manifest_names = kind
        .manifest
        .map(|platform| (format!("{platform}.json"), format!("{platform}.json.sig")));
    let mut names = vec![name.clone(), format!("{name}.sha256")];
    if let Some((manifest, signature)) = &manifest_names {
        names.extend([manifest.clone(), signature.clone()]);
    }
    for asset in &names {
        github
            .download(repository, release, asset, &staging.join(asset))
            .await?;
    }
    // Checked before the archive replaces anything: it must be the file the manifest names.
    let manifest = match &manifest_names {
        Some((manifest, signature)) => {
            let (manifest, sha256) = signed_manifest(&staging, manifest, signature, name)?;
            ensure!(
                file_sha256(&staging.join(name))? == sha256,
                "{name}: the signed manifest names another SHA-256"
            );
            Some(manifest)
        }
        None => None,
    };
    let (size, actual) = keep_verified(&staging, name, files)?;
    fs::remove_dir_all(&staging)?;
    let mut entry = json!({
        "product": kind.product,
        "platform": kind.platform,
        "repository": repository,
        "version": version,
        "name": name,
        "size": size,
        "sha256": actual,
    });
    if let Some(manifest) = manifest {
        entry["manifest"] = manifest;
    }
    Ok(entry)
}

/// A Daemon release's signed manifest as the Server offers it (`text`, the exact bytes the release
/// signs, and `signature`, the base64 `.sig`), and the archive SHA-256 it names, which must be the
/// file's. The installed Daemon checks the signature with its own key; this only keeps the pair
/// consistent with the file it is offered beside.
fn signed_manifest(
    staging: &Path,
    manifest: &str,
    signature: &str,
    archive: &str,
) -> Result<(Value, String)> {
    let text = fs::read_to_string(staging.join(manifest))?;
    let signature = fs::read_to_string(staging.join(signature))?
        .trim()
        .to_owned();
    let offered = json!({"text": text, "signature": signature});
    ensure!(
        offered_manifest(&offered),
        "{manifest}: too large, or not signed with an Ed25519 signature"
    );
    let parsed: Value = serde_json::from_str(&text).context("manifest is not JSON")?;
    ensure!(
        parsed["binary"]["asset"] == archive,
        "{manifest}: names another archive"
    );
    let sha256 = parsed["binary"]["sha256"]
        .as_str()
        .context("manifest names no SHA-256")?
        .to_ascii_lowercase();
    Ok((offered, sha256))
}

/// A manifest the Server offers: at most 2 KiB (a release's is about half that) with what can be
/// an Ed25519 signature, 64 bytes in padded base64.
fn offered_manifest(manifest: &Value) -> bool {
    let (Some(text), Some(signature)) = (manifest["text"].as_str(), manifest["signature"].as_str())
    else {
        return false;
    };
    // 64 bytes are 86 base64 characters and `==`.
    (1..=2048).contains(&text.len())
        && signature.len() == 88
        && signature.ends_with("==")
        && signature[..86]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"+/".contains(&byte))
}

/// Moves `name` from `staging` into `files` once its SHA-256 matches the release's `.sha256`
/// beside it; returns its size and SHA-256.
fn keep_verified(staging: &Path, name: &str, files: &Path) -> Result<(u64, String)> {
    let expected = fs::read_to_string(staging.join(format!("{name}.sha256")))?
        .split_whitespace()
        .next()
        .map(str::to_ascii_lowercase)
        .context("empty checksum file")?;
    ensure!(
        expected.len() == 64 && expected.bytes().all(|b| b.is_ascii_hexdigit()),
        "malformed checksum"
    );
    let downloaded = staging.join(name);
    let actual = file_sha256(&downloaded)?;
    ensure!(actual == expected, "SHA-256 mismatch");
    let size = fs::metadata(&downloaded)?.len();
    set_mode(&downloaded, 0o644)?;
    fs::rename(&downloaded, files.join(name))?;
    Ok((size, actual))
}

/// Adds the update package of `entry`'s release to it as `update` (`name`, `size`, `sha256` and
/// the updater `signature`) once the release carries the package, its `.sha256` and its `.sig`.
/// A package already kept stays; one that cannot be fetched leaves the download without it and
/// returns its name.
async fn attach_update(
    github: &impl GitHub,
    listed: &Listing,
    kind: &Download,
    update: fn(&str) -> String,
    entry: &mut Value,
    files: &Path,
) -> Result<(), String> {
    let Some(version) = entry["version"].as_str().map(str::to_owned) else {
        return Ok(());
    };
    let name = update(&version);
    let kept = &entry["update"];
    if kept["name"] == name.as_str()
        && fs::metadata(files.join(&name))
            .is_ok_and(|file| file.is_file() && kept["size"] == file.len())
    {
        return Ok(());
    }
    if let Some(entry) = entry.as_object_mut() {
        entry.remove("update");
    }
    let tag = format!("{}{version}", kind.tag_prefix);
    let assets = [
        name.clone(),
        format!("{name}.sha256"),
        format!("{name}.sig"),
    ];
    // The package and its signature come from the release the download came from.
    let Some(from) = entry["repository"].as_str().map(str::to_owned) else {
        return Ok(());
    };
    let Some((_, repository, release)) =
        offered(listed, kind.tag_prefix).find(|(_, repository, release)| {
            *repository == from && release["tag_name"] == tag.as_str() && carries(release, &assets)
        })
    else {
        return Ok(());
    };
    match fetch_update(github, repository, release, &name, entry, files).await {
        Ok(update) => {
            entry["update"] = update;
            Ok(())
        }
        Err(error) => {
            eprintln!("{name}: {error:#}");
            Err(name)
        }
    }
}

async fn fetch_update(
    github: &impl GitHub,
    repository: &str,
    release: &Value,
    name: &str,
    download: &Value,
    files: &Path,
) -> Result<Value> {
    let staging = fresh_staging(files)?;
    let signature_name = format!("{name}.sig");
    // The Windows installer is the download itself, already verified; only its signature is new.
    let same_file = download["name"] == name;
    let mut names = vec![signature_name.clone()];
    if !same_file {
        names.extend([name.to_owned(), format!("{name}.sha256")]);
    }
    for asset in &names {
        github
            .download(repository, release, asset, &staging.join(asset))
            .await?;
    }
    let signature = fs::read_to_string(staging.join(&signature_name))?
        .trim()
        .to_owned();
    ensure!(
        (1..=4096).contains(&signature.len())
            && signature
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b)),
        "malformed updater signature"
    );
    let (size, sha256) = if same_file {
        (
            download["size"].as_u64().context("download size")?,
            download["sha256"]
                .as_str()
                .context("download SHA-256")?
                .to_owned(),
        )
    } else {
        keep_verified(&staging, name, files)?
    };
    fs::remove_dir_all(&staging)?;
    Ok(json!({
        "name": name,
        "size": size,
        "sha256": sha256,
        "signature": signature,
    }))
}
