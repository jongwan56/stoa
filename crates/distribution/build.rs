//! Reads the distribution config (`distribution/official.json`, or the file in `distribution/`
//! that `STOA_DISTRIBUTION` names, relative to the repository root) and writes its values as Rust
//! items.
use std::{
    env, fs,
    path::{Path, PathBuf},
};

use serde::Deserialize;

#[path = "src/host_name.rs"]
mod host_name;
#[path = "src/url_scheme.rs"]
mod url_scheme;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Distribution {
    app_id: String,
    app_link_origin: String,
    app_url_scheme: String,
    android_signing_certificates: Vec<String>,
    daemon_release_public_key: PathBuf,
    /// Checked here; the Desktop release script reads it from the same file.
    desktop_signing_team: String,
    #[expect(dead_code, reason = "the Desktop build reads it from the same file")]
    desktop_updater_public_key: String,
    release_repository: String,
    /// Checked here; operators of self-hosted Servers read it (`distribution/README.md`).
    service_origin: String,
}

fn main() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("Cargo sets it"));
    let root = manifest.join("../..");
    println!("cargo:rerun-if-env-changed=STOA_DISTRIBUTION");
    let chosen = env::var("STOA_DISTRIBUTION").unwrap_or_default();
    let chosen = chosen.trim();
    let file = if chosen.is_empty() {
        root.join("distribution/official.json")
    } else if chosen
        .strip_prefix("distribution/")
        .is_some_and(|name| file_name(name) && name.ends_with(".json"))
    {
        root.join(chosen)
    } else {
        panic!(
            "STOA_DISTRIBUTION {chosen:?} must name a .json file directly in distribution/, \
             such as distribution/mine.json"
        )
    };
    println!("cargo:rerun-if-changed={}", file.display());
    let text = fs::read_to_string(&file)
        .unwrap_or_else(|error| panic!("distribution config {}: {error}", file.display()));
    let config: Distribution = serde_json::from_str(&text)
        .unwrap_or_else(|error| panic!("distribution config {}: {error}", file.display()));
    // Next to the config, so the Server image, which copies only `distribution/`, has it too.
    if !config
        .daemon_release_public_key
        .to_str()
        .is_some_and(file_name)
    {
        panic!(
            "distribution config {}: daemonReleasePublicKey {:?} must name a file next to it",
            file.display(),
            config.daemon_release_public_key
        );
    }
    let key = file
        .parent()
        .expect("a file has a directory")
        .join(&config.daemon_release_public_key);
    println!("cargo:rerun-if-changed={}", key.display());
    validate(&config, &key)
        .unwrap_or_else(|error| panic!("distribution config {}: {error}", file.display()));

    let certificates = config
        .android_signing_certificates
        .iter()
        .map(|value| format!("{value:?}"))
        .collect::<Vec<_>>()
        .join(", ");
    let key = fs::canonicalize(&key).expect("validated above");
    let generated = format!(
        "/// The application identifier: the Android `applicationId`, the Desktop bundle identifier and the
/// prefix of the Daemon's macOS service labels and signing identifiers. A macro, so `concat!` can
/// build those names at compile time.
#[macro_export]
macro_rules! app_id {{
    () => {{
        {app_id:?}
    }};
}}

/// The Server origin whose links the Android app opens as verified App Links, invitations that
/// other Servers hand to the app among them.
pub const APP_LINK_ORIGIN: &str = {app_link_origin:?};

/// The custom URL scheme the Desktop and Android apps register for links without secrets, and the
/// Desktop also for invitations.
pub const APP_URL_SCHEME: &str = {app_url_scheme:?};

/// SHA-256 fingerprints of the certificates that sign this distribution's Android app.
pub const ANDROID_SIGNING_CERTIFICATES: &[&str] = &[{certificates}];

/// The PEM public key that signs this distribution's Daemon releases.
pub const DAEMON_RELEASE_PUBLIC_KEY: &str = include_str!({key:?});

/// The GitHub repository that publishes this distribution's releases, `owner/name`.
pub const RELEASE_REPOSITORY: &str = {release_repository:?};
",
        app_id = config.app_id,
        app_link_origin = config.app_link_origin,
        app_url_scheme = config.app_url_scheme,
        release_repository = config.release_repository,
    );
    let out = PathBuf::from(env::var("OUT_DIR").expect("Cargo sets it"));
    fs::write(out.join("distribution.rs"), generated).expect("OUT_DIR is writable");
}

/// A plain file name in `distribution/`, the only place the distribution's files live
/// (`distribution/README.md`): every build resolves it alike, and the Server image has it.
fn file_name(name: &str) -> bool {
    name.bytes()
        .next()
        .is_some_and(|b| b.is_ascii_alphanumeric())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn https_origin(field: &str, value: &str) -> Result<(), String> {
    let origin = value
        .strip_prefix("https://")
        .ok_or(format!("{field} must be an https origin"))?;
    if origin.is_empty() || origin.contains(['/', '?', '#', '@']) {
        return Err(format!(
            "{field} {value:?} must be only scheme and host, such as https://stoa.example.com"
        ));
    }
    Ok(())
}

fn validate(config: &Distribution, key: &Path) -> Result<(), String> {
    let segments: Vec<&str> = config.app_id.split('.').collect();
    let segment_ok = |segment: &&str| {
        segment
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_lowercase())
            && segment
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    };
    if segments.len() < 2 || !segments.iter().all(segment_ok) {
        return Err(format!(
            "appId {:?} must be a reverse-domain name of lowercase segments, such as com.example.stoa",
            config.app_id
        ));
    }
    if !config
        .app_link_origin
        .strip_prefix("https://")
        .is_some_and(host_name::is_host_name)
    {
        return Err(format!(
            "appLinkOrigin {:?} must be https:// and a lowercase host name without a port, such as https://stoa.example.com: Android declares the host alone and verifies it on port 443",
            config.app_link_origin
        ));
    }
    if !url_scheme::is_app_url_scheme(&config.app_url_scheme) {
        return Err(format!(
            "appUrlScheme {:?} must be a URL scheme of its own: a lowercase letter, then lowercase letters, digits, `+`, `-` or `.`, and none that browsers or the system handle themselves, such as https or file",
            config.app_url_scheme
        ));
    }
    https_origin("serviceOrigin", &config.service_origin)?;
    if config.android_signing_certificates.is_empty() {
        return Err("androidSigningCertificates must name at least one certificate".into());
    }
    for fingerprint in &config.android_signing_certificates {
        let pairs: Vec<&str> = fingerprint.split(':').collect();
        if pairs.len() != 32
            || !pairs.iter().all(|pair| {
                pair.len() == 2
                    && pair
                        .chars()
                        .all(|c| c.is_ascii_digit() || ('A'..='F').contains(&c))
            })
        {
            return Err(format!(
                "androidSigningCertificates entry {fingerprint:?} must be a SHA-256 fingerprint like AB:CD:…"
            ));
        }
    }
    let pem = fs::read_to_string(key)
        .map_err(|error| format!("daemonReleasePublicKey {}: {error}", key.display()))?;
    if !pem.trim_start().starts_with("-----BEGIN PUBLIC KEY-----") {
        return Err(format!(
            "daemonReleasePublicKey {} is not a PEM public key",
            key.display()
        ));
    }
    let team = &config.desktop_signing_team;
    if team.len() != 10
        || !team
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    {
        return Err(format!(
            "desktopSigningTeam {team:?} must be an Apple Team ID, ten uppercase letters and digits"
        ));
    }
    let mut repository = config.release_repository.split('/');
    let valid_part = |part: Option<&str>| part.is_some_and(|part| !part.is_empty());
    if !(valid_part(repository.next())
        && valid_part(repository.next())
        && repository.next().is_none())
    {
        return Err(format!(
            "releaseRepository {:?} must be owner/name",
            config.release_repository
        ));
    }
    Ok(())
}
