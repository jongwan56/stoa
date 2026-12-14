//! The Web build `stoa try` serves: a directory given with `--web-root`, or the one released with
//! this Daemon. The release puts it next to the Daemon archives as `stoa-web-<version>.tar.gz`
//! with a manifest, `web.json`, signed by the same release key. It is downloaded once, verified
//! and unpacked into the user's cache directory, under a key of this Daemon's distribution (its
//! release repository and release key) and its version, beside the signed manifest. A cached build
//! is served only once that manifest verifies again with this Daemon's key and names this Daemon's
//! release and commit, so a build of another distribution, or another build of the same version,
//! is never served in its place.

use std::{
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
};

use semver::Version;
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::{
    error::{DaemonError, DaemonResult},
    update::{
        DOWNLOAD_TIMEOUT, ReleaseAsset, build_http_client, download, http_client_builder,
        validate_asset, verify_asset, verify_manifest_signature,
    },
};

const MAX_ARCHIVE_BYTES: u64 = 128 * 1024 * 1024;
const MAX_UNPACKED_BYTES: u64 = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES: usize = 64 * 1024;
const MANIFEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
/// A cache entry: the unpacked build, served as it is, and the signed manifest it was verified
/// against, written before the entry is moved into place.
const WEB: &str = "web";
const MANIFEST: &str = "web.json";
const SIGNATURE: &str = "web.json.sig";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WebManifest {
    schema_version: u16,
    version: String,
    tag: String,
    commit: String,
    web: ReleaseAsset,
}

/// The directory to serve the Web from.
pub async fn resolve(given: Option<PathBuf>) -> DaemonResult<PathBuf> {
    if let Some(root) = given {
        if !root.join("index.html").is_file() {
            return Err(DaemonError::configuration(format!(
                "{} holds no Web build (index.html)",
                root.display()
            )));
        }
        return Ok(root);
    }
    let version = Version::parse(crate::DAEMON_VERSION)
        .map_err(|error| DaemonError::configuration(format!("Daemon version: {error}")))?;
    if version == Version::new(0, 0, 0) {
        return Err(DaemonError::configuration(
            "this is a local build, which has no released Web build; build one with \
             `bun run --filter @stoa/web build` and pass `--web-root apps/web/dist`",
        ));
    }
    // Only a release carries a Web build; a build with a prerelease version is not one.
    if !version.pre.is_empty() {
        return Err(DaemonError::configuration(format!(
            "{version} is not a release of {}, which publishes a Web build with each release; \
             build one with `bun run --filter @stoa/web build` and pass `--web-root apps/web/dist`",
            stoa_distribution::RELEASE_REPOSITORY
        )));
    }
    let base = directories::BaseDirs::new()
        .ok_or_else(|| DaemonError::configuration("user directories are unavailable"))?;
    let cache = base
        .cache_dir()
        .join("stoa")
        .join("web")
        .join(distribution_key(
            stoa_distribution::RELEASE_REPOSITORY,
            stoa_distribution::DAEMON_RELEASE_PUBLIC_KEY,
        ));
    let tag = format!("daemon-v{version}");
    let verify = |manifest: &str, signature: &str| {
        verify_manifest_signature(manifest.as_bytes(), signature.as_bytes())?;
        validate_manifest(
            &serde_json::from_str(manifest)?,
            &tag,
            &version,
            env!("STOA_BUILD_COMMIT"),
        )
    };
    cached(&cache, &version, verify, |staging| fetch(&version, staging)).await
}

/// The cache directory of one distribution: the release repository its Web builds come from and
/// the key that signs them, so two distributions never share an entry, even at the same version.
fn distribution_key(repository: &str, release_public_key: &str) -> String {
    let digest = Sha256::new()
        .chain_update(repository.as_bytes())
        .chain_update([0])
        .chain_update(release_public_key.as_bytes())
        .finalize();
    digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The cached Web build for `version`, served only once `verify` accepts the manifest and
/// signature kept with it. When there is none, or the kept one is not this Daemon's, `fetch`
/// puts a verified build in `<staging>/web` and returns the manifest and signature it verified.
/// Sessions take turns on each version, so one waits for another's download instead of
/// replacing the build that one serves.
async fn cached<V, F, Fetched>(
    cache: &Path,
    version: &Version,
    verify: V,
    fetch: F,
) -> DaemonResult<PathBuf>
where
    V: Fn(&str, &str) -> DaemonResult<()>,
    F: FnOnce(PathBuf) -> Fetched,
    Fetched: Future<Output = DaemonResult<(String, String)>>,
{
    let entry = cache.join(version.to_string());
    if verified(&entry, &verify) {
        return Ok(entry.join(WEB));
    }
    fs::create_dir_all(cache)?;
    let _lock = lock(&cache.join(format!("{version}.lock"))).await?;
    if verified(&entry, &verify) {
        return Ok(entry.join(WEB));
    }
    if entry.exists() {
        eprintln!(
            "The cached Web build in {} is not this Daemon's; replacing it.",
            entry.display()
        );
    }
    let staging = cache.join(format!(".staging-{}", uuid::Uuid::now_v7()));
    fs::create_dir(&staging)?;
    let result = async {
        let (manifest, signature) = fetch(staging.clone()).await?;
        if !staging.join(WEB).join("index.html").is_file() {
            return Err(DaemonError::installation(
                "the Web build holds no index.html",
            ));
        }
        fs::write(staging.join(MANIFEST), manifest)?;
        fs::write(staging.join(SIGNATURE), signature)?;
        if entry.exists() {
            fs::remove_dir_all(&entry)?;
        }
        fs::rename(&staging, &entry)?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result.map(|()| entry.join(WEB))
}

/// Whether `entry` holds an unpacked build whose kept manifest and signature `verify` accepts.
fn verified(entry: &Path, verify: impl Fn(&str, &str) -> DaemonResult<()>) -> bool {
    let read = |name| {
        let path = entry.join(name);
        fs::metadata(&path)
            .is_ok_and(|file| file.is_file() && file.len() <= MAX_MANIFEST_BYTES as u64)
            .then(|| fs::read_to_string(path).ok())
            .flatten()
    };
    let (Some(manifest), Some(signature)) = (read(MANIFEST), read(SIGNATURE)) else {
        return false;
    };
    entry.join(WEB).join("index.html").is_file() && verify(&manifest, &signature).is_ok()
}

async fn lock(path: &Path) -> DaemonResult<fs::File> {
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    if fs2::FileExt::try_lock_exclusive(&file).is_ok() {
        return Ok(file);
    }
    eprintln!("Waiting for another `stoa try` to finish getting the Web build…");
    stoa_text::spawn_blocking(move || fs2::FileExt::lock_exclusive(&file).map(|()| file))
        .await
        .map_err(|error| DaemonError::installation(format!("Web build lock: {error}")))?
        .map_err(Into::into)
}

async fn fetch(version: &Version, staging: PathBuf) -> DaemonResult<(String, String)> {
    eprintln!("Downloading the Web build for Stoa {version}…");
    let tag = format!("daemon-v{version}");
    let base = format!(
        "https://github.com/{}/releases/download/{tag}/",
        stoa_distribution::RELEASE_REPOSITORY
    );
    let client = web_client(MANIFEST_TIMEOUT)?;
    let manifest_text = small_text(&client, &format!("{base}web.json")).await?;
    let signature = small_text(&client, &format!("{base}web.json.sig")).await?;
    verify_manifest_signature(manifest_text.as_bytes(), signature.as_bytes())?;
    let manifest: WebManifest = serde_json::from_str(&manifest_text)?;
    validate_manifest(&manifest, &tag, version, env!("STOA_BUILD_COMMIT"))?;

    let archive = staging.join(&manifest.web.asset);
    download(
        &web_client(DOWNLOAD_TIMEOUT)?,
        "the Web build",
        &format!("{base}{}", manifest.web.asset),
        &archive,
        manifest.web.size,
    )
    .await?;
    verify_asset(&archive, &manifest.web)?;
    unpack(fs::File::open(&archive)?, &staging.join(WEB))?;
    fs::remove_file(&archive)?;
    Ok((manifest_text, signature))
}

/// Releases are served over HTTPS, and so are their redirects.
fn web_client(timeout: std::time::Duration) -> DaemonResult<reqwest::Client> {
    build_http_client(http_client_builder(timeout).https_only(true))
}

async fn small_text(client: &reqwest::Client, url: &str) -> DaemonResult<String> {
    let failed = |error: reqwest::Error| {
        DaemonError::installation(format!("could not download {url}: {error}"))
    };
    let mut response = client
        .get(url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(failed)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(failed)? {
        if bytes.len() + chunk.len() > MAX_MANIFEST_BYTES {
            return Err(DaemonError::installation(format!("{url} is too large")));
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8(bytes).map_err(|_| DaemonError::installation(format!("{url} is not text")))
}

/// The manifest must name this Daemon's release and the commit it was built from.
fn validate_manifest(
    manifest: &WebManifest,
    tag: &str,
    version: &Version,
    commit: &str,
) -> DaemonResult<()> {
    if manifest.schema_version != 1
        || manifest.tag != tag
        || manifest.version != version.to_string()
        || manifest.commit != commit
    {
        return Err(DaemonError::installation(
            "the Web manifest does not match this Daemon's release",
        ));
    }
    validate_asset(
        &manifest.web,
        &format!("stoa-web-{version}.tar.gz"),
        MAX_ARCHIVE_BYTES,
    )
}

/// Unpacks a gzipped tar of regular files and directories into `destination`, refusing absolute
/// paths, `..`, links and more than `MAX_UNPACKED_BYTES`.
fn unpack(archive: impl Read, destination: &Path) -> DaemonResult<()> {
    fs::create_dir_all(destination)?;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(archive));
    let mut total = 0u64;
    for entry in tar.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let relative: PathBuf = path
            .components()
            .filter(|component| !matches!(component, Component::CurDir))
            .collect();
        if relative.as_os_str().is_empty() {
            continue;
        }
        if !relative
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
        {
            return Err(DaemonError::installation(format!(
                "the Web build names a path outside itself: {}",
                path.display()
            )));
        }
        let target = destination.join(&relative);
        match entry.header().entry_type() {
            tar::EntryType::Directory => fs::create_dir_all(&target)?,
            tar::EntryType::Regular => {
                total += entry.size();
                if total > MAX_UNPACKED_BYTES {
                    return Err(DaemonError::installation("the Web build is too large"));
                }
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)?;
                }
                std::io::copy(&mut entry, &mut fs::File::create(&target)?)?;
            }
            other => {
                return Err(DaemonError::installation(format!(
                    "the Web build holds a {other:?} entry: {}",
                    path.display()
                )));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn archive(entries: &[(&str, tar::EntryType, &[u8])]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        for (path, kind, contents) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(*kind);
            header.set_size(contents.len() as u64);
            header.set_mode(0o644);
            // `set_path` refuses `..`, which is exactly what an attacker would write.
            let name = header.as_old_mut().name.as_mut();
            name[..path.len()].copy_from_slice(path.as_bytes());
            header.set_cksum();
            builder.append(&header, *contents).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn temporary() -> PathBuf {
        let path = std::env::temp_dir().join(format!("stoa-web-test-{}", uuid::Uuid::now_v7()));
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn a_web_build_unpacks_its_files_and_directories() {
        let root = temporary();
        let destination = root.join("web");
        unpack(
            archive(&[
                ("./", tar::EntryType::Directory, b""),
                (
                    "./index.html",
                    tar::EntryType::Regular,
                    b"<title>Stoa</title>",
                ),
                ("./assets/app.js", tar::EntryType::Regular, b"export {}"),
            ])
            .as_slice(),
            &destination,
        )
        .unwrap();
        assert_eq!(
            fs::read(destination.join("index.html")).unwrap(),
            b"<title>Stoa</title>"
        );
        assert_eq!(
            fs::read(destination.join("assets/app.js")).unwrap(),
            b"export {}"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_web_build_cannot_reach_outside_itself_or_hold_links() {
        for entries in [
            vec![("../escape.txt", tar::EntryType::Regular, b"x".as_slice())],
            vec![("/etc/escape.txt", tar::EntryType::Regular, b"x".as_slice())],
            vec![("link", tar::EntryType::Symlink, b"".as_slice())],
        ] {
            let root = temporary();
            let destination = root.join("web");
            assert!(
                unpack(archive(&entries).as_slice(), &destination).is_err(),
                "{entries:?}"
            );
            assert!(!root.join("escape.txt").exists());
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn a_web_manifest_names_this_release_its_commit_and_its_archive() {
        let version = Version::new(0, 3, 1);
        let commit = "a".repeat(40);
        let manifest = |tag: &str, asset: &str, commit: &str| WebManifest {
            schema_version: 1,
            version: "0.3.1".into(),
            tag: tag.into(),
            commit: commit.into(),
            web: ReleaseAsset {
                asset: asset.into(),
                size: 1024,
                sha256: "b".repeat(64),
            },
        };
        let valid = |tag, asset, manifest_commit| {
            validate_manifest(
                &manifest(tag, asset, manifest_commit),
                "daemon-v0.3.1",
                &version,
                &commit,
            )
            .is_ok()
        };
        assert!(valid("daemon-v0.3.1", "stoa-web-0.3.1.tar.gz", &commit));
        assert!(!valid("daemon-v0.3.0", "stoa-web-0.3.1.tar.gz", &commit));
        assert!(!valid("daemon-v0.3.1", "stoa-web-0.3.0.tar.gz", &commit));
        assert!(!valid(
            "daemon-v0.3.1",
            "stoa-web-0.3.1.tar.gz",
            &"c".repeat(40)
        ));
    }

    /// Accepts only the manifest `expected`, as the Daemon accepts only its own signed release.
    fn accepting(expected: &str) -> impl Fn(&str, &str) -> DaemonResult<()> + use<'_> {
        move |manifest, signature| {
            if manifest == expected && signature == "signature" {
                Ok(())
            } else {
                Err(DaemonError::installation("not this Daemon's release"))
            }
        }
    }

    async fn fetched(staging: PathBuf, manifest: &str) -> DaemonResult<(String, String)> {
        fs::create_dir(staging.join(WEB))?;
        fs::write(
            staging.join("web/index.html"),
            format!("<title>{manifest}</title>"),
        )?;
        Ok((manifest.to_owned(), "signature".to_owned()))
    }

    #[tokio::test]
    async fn a_session_waits_for_the_web_build_another_one_is_getting() {
        let cache = temporary();
        let version = Version::new(0, 3, 1);
        let entry = cache.join("0.3.1");
        let held = lock(&cache.join("0.3.1.lock")).await.unwrap();
        let waiting = tokio::spawn({
            let cache = cache.clone();
            let version = version.clone();
            async move {
                cached(&cache, &version, accepting("ours"), |_| async {
                    Err(DaemonError::installation("fetched a second time"))
                })
                .await
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert!(!waiting.is_finished());
        // The other session finishes and lets go.
        fs::create_dir_all(entry.join(WEB)).unwrap();
        fs::write(entry.join("web/index.html"), "<title>Stoa</title>").unwrap();
        fs::write(entry.join(MANIFEST), "ours").unwrap();
        fs::write(entry.join(SIGNATURE), "signature").unwrap();
        drop(held);
        assert_eq!(waiting.await.unwrap().unwrap(), entry.join(WEB));

        // A version nobody has yet is fetched once and kept with its signed manifest.
        let next = Version::new(0, 3, 2);
        let served = cached(&cache, &next, accepting("next"), |staging| {
            fetched(staging, "next")
        })
        .await
        .unwrap();
        assert_eq!(served, cache.join("0.3.2").join(WEB));
        assert_eq!(
            fs::read(cache.join("0.3.2").join(MANIFEST)).unwrap(),
            b"next"
        );
        let again = cached(&cache, &next, accepting("next"), |_| async {
            Err(DaemonError::installation("fetched a second time"))
        })
        .await
        .unwrap();
        assert_eq!(again, served);
        assert!(fs::read_dir(&cache).unwrap().all(|item| {
            !item
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".staging-")
        }));
        fs::remove_dir_all(cache).unwrap();
    }

    #[tokio::test]
    async fn a_cached_web_build_this_daemon_cannot_verify_is_never_served() {
        let cache = temporary();
        let version = Version::new(0, 3, 1);
        let entry = cache.join("0.3.1");
        // Another build of the same version, or one without its manifest, as an older cache left.
        for (manifest, signature) in [(Some("theirs"), Some("signature")), (None, None)] {
            fs::create_dir_all(entry.join(WEB)).unwrap();
            fs::write(entry.join("web/index.html"), "<title>theirs</title>").unwrap();
            if let (Some(manifest), Some(signature)) = (manifest, signature) {
                fs::write(entry.join(MANIFEST), manifest).unwrap();
                fs::write(entry.join(SIGNATURE), signature).unwrap();
            }
            let served = cached(&cache, &version, accepting("ours"), |staging| {
                fetched(staging, "ours")
            })
            .await
            .unwrap();
            assert_eq!(
                fs::read_to_string(served.join("index.html")).unwrap(),
                "<title>ours</title>"
            );
            fs::remove_dir_all(&entry).unwrap();
        }
        // A fetch that fails leaves nothing that could be served.
        let failed = cached(&cache, &version, accepting("ours"), |staging| async move {
            fs::create_dir(staging.join(WEB))?;
            Err(DaemonError::installation("download failed"))
        })
        .await;
        assert!(failed.is_err());
        assert!(!entry.exists());
        fs::remove_dir_all(cache).unwrap();
    }

    #[test]
    fn each_distribution_has_its_own_cache() {
        let official = distribution_key("owner/stoa", "key one");
        assert_eq!(official, distribution_key("owner/stoa", "key one"));
        assert_eq!(official.len(), 32);
        assert_ne!(official, distribution_key("fork/stoa", "key one"));
        assert_ne!(official, distribution_key("owner/stoa", "key two"));
        // The two parts cannot run into each other.
        assert_ne!(
            distribution_key("owner/stoa", "key"),
            distribution_key("owner/stoak", "ey")
        );
    }
}
