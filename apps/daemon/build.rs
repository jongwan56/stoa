// Cargo runs this, never the Daemon, so no console policy applies.
#[expect(clippy::disallowed_methods)]
fn main() {
    println!("cargo:rerun-if-changed=migrations");
    println!("cargo:rerun-if-env-changed=STOA_BUILD_COMMIT");
    println!("cargo:rerun-if-env-changed=STOA_RELEASE_VERSION");
    let version = match std::env::var("STOA_RELEASE_VERSION") {
        Ok(raw) => {
            let trimmed = raw.trim();
            assert!(
                !trimmed.is_empty() && trimmed != "unknown",
                "STOA_RELEASE_VERSION is set but invalid ({raw:?}); unset it for local builds or pass a release version"
            );
            trimmed.to_owned()
        }
        Err(std::env::VarError::NotPresent) => env!("CARGO_PKG_VERSION").into(),
        Err(std::env::VarError::NotUnicode(_)) => {
            panic!("STOA_RELEASE_VERSION must be valid UTF-8")
        }
    };
    println!("cargo:rustc-env=STOA_DAEMON_VERSION={version}");
    let commit = std::env::var("STOA_BUILD_COMMIT")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            std::process::Command::new("git")
                .args(["rev-parse", "HEAD"])
                .output()
                .ok()
                .filter(|output| output.status.success())
                .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        })
        .unwrap_or_else(|| "unknown".into());
    println!("cargo:rustc-env=STOA_BUILD_COMMIT={commit}");
}
