// The same check of `appUrlScheme` as `crates/distribution` applies.
#[path = "../../../crates/distribution/src/url_scheme.rs"]
mod url_scheme;

fn main() {
    println!("cargo:rerun-if-env-changed=STOA_BUILD_COMMIT");
    let commit = std::env::var("STOA_BUILD_COMMIT")
        .ok()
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
    // The bundle identifier, as `tauri build --config` may override it, for code that must name the
    // app before Tauri runs (Windows notifications).
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=../../../crates/distribution/src/url_scheme.rs");
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    let base: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string("tauri.conf.json").expect("tauri.conf.json is readable"),
    )
    .expect("tauri.conf.json is JSON");
    let overlay: Option<serde_json::Value> = std::env::var("TAURI_CONFIG")
        .ok()
        .map(|value| serde_json::from_str(&value).expect("TAURI_CONFIG is JSON"));
    let configured = |read: fn(&serde_json::Value) -> Option<&str>| {
        overlay
            .as_ref()
            .and_then(read)
            .or_else(|| read(&base))
            .map(str::to_owned)
    };
    let identifier = configured(|value| value["identifier"].as_str())
        .expect("the Tauri config names an identifier");
    let updater_key = configured(|value| value["plugins"]["updater"]["pubkey"].as_str())
        .expect("the Tauri config names an updater key");
    // The bundler registers these with macOS and the Windows installer.
    let schemes = overlay
        .as_ref()
        .map(|value| &value["plugins"]["deep-link"]["desktop"]["schemes"])
        .filter(|schemes| !schemes.is_null())
        .unwrap_or(&base["plugins"]["deep-link"]["desktop"]["schemes"])
        .clone();
    // `tauri.conf.json` carries the official distribution's identifier, updater key and URL
    // scheme; another
    // distribution passes its own through `tooling/desktop-build.ts` (distribution/README.md).
    // A build that would carry other values than the chosen distribution's stops here.
    println!("cargo:rerun-if-env-changed=STOA_DISTRIBUTION");
    let root = std::fs::canonicalize(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."))
        .expect("the repository root exists");
    // The same file `crates/distribution` reads, which also requires it to sit directly in
    // `distribution/`.
    let chosen = std::env::var("STOA_DISTRIBUTION").unwrap_or_default();
    let chosen = match chosen.trim() {
        "" => "distribution/official.json",
        chosen => chosen,
    };
    assert!(
        chosen.strip_prefix("distribution/").is_some_and(|name| {
            name.ends_with(".json")
                && name
                    .bytes()
                    .next()
                    .is_some_and(|b| b.is_ascii_alphanumeric())
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        }),
        "STOA_DISTRIBUTION {chosen:?} must name a .json file directly in distribution/, such as \
         distribution/mine.json"
    );
    let distribution = root.join(chosen);
    println!("cargo:rerun-if-changed={}", distribution.display());
    let chosen: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(&distribution)
            .unwrap_or_else(|error| panic!("{}: {error}", distribution.display())),
    )
    .unwrap_or_else(|error| panic!("{}: {error}", distribution.display()));
    let scheme = chosen["appUrlScheme"]
        .as_str()
        .filter(|scheme| url_scheme::is_app_url_scheme(scheme))
        .unwrap_or_else(|| {
            panic!(
                "{}: appUrlScheme must be a URL scheme of its own (distribution/README.md)",
                distribution.display()
            )
        });
    if chosen["appId"].as_str() != Some(identifier.as_str())
        || chosen["desktopUpdaterPublicKey"].as_str() != Some(updater_key.as_str())
        || schemes != serde_json::json!([scheme])
    {
        panic!(
            "the Tauri config builds {identifier}, not the appId, desktopUpdaterPublicKey and \
             appUrlScheme of {}; build the Desktop with `bun run --filter @stoa/desktop build`, \
             which passes them",
            distribution.display()
        );
    }
    println!("cargo:rustc-env=STOA_APP_IDENTIFIER={identifier}");
    // The scheme of the links the app takes (`src/deep_link.rs`).
    println!("cargo:rustc-env=STOA_APP_URL_SCHEME={scheme}");
    // The version the app reports and updates from, which Tauri also writes into the bundles: the
    // one the Desktop's files name, or a release build's prerelease of it, `<version>-alpha.N`
    // (`tooling/desktop-build.ts`).
    let version =
        configured(|value| value["version"].as_str()).expect("the Tauri config names a version");
    let package = env!("CARGO_PKG_VERSION");
    let prerelease = version
        .strip_prefix(package)
        .and_then(|rest| rest.strip_prefix("-alpha."));
    assert!(
        version == package
            || prerelease.is_some_and(|number| {
                !number.starts_with('0')
                    && (1..=2).contains(&number.len())
                    && number.bytes().all(|b| b.is_ascii_digit())
            }),
        "the Tauri config builds version {version}, which is neither {package}, the version of \
         stoa-desktop, nor a prerelease {package}-alpha.N of it"
    );
    println!("cargo:rustc-env=STOA_DESKTOP_VERSION={version}");
    let target = std::env::var("TARGET").expect("Cargo provides TARGET");
    if !(target.contains("apple-darwin") || target.contains("windows")) {
        return;
    }
    if target.contains("apple-darwin") {
        cc::Build::new()
            .file("src/notifications.m")
            .flag("-fobjc-arc")
            .compile("stoa_notifications");
        cc::Build::new()
            .file("src/traffic_lights.m")
            .flag("-fobjc-arc")
            .compile("stoa_traffic_lights");
        cc::Build::new()
            .file("src/main_window.m")
            .flag("-fobjc-arc")
            .compile("stoa_main_window");
        cc::Build::new()
            .file("src/system_activity.m")
            .flag("-fobjc-arc")
            .compile("stoa_system_activity");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=CoreGraphics");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rerun-if-changed=src/notifications.m");
        println!("cargo:rerun-if-changed=src/traffic_lights.m");
        println!("cargo:rerun-if-changed=src/main_window.m");
        println!("cargo:rerun-if-changed=src/system_activity.m");
    }
    if target.contains("windows") {
        println!("cargo:rerun-if-changed=windows/app.manifest");
    }
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .windows_attributes(
                tauri_build::WindowsAttributes::new()
                    .app_manifest(include_str!("windows/app.manifest")),
            )
            .app_manifest(tauri_build::AppManifest::new().commands(&[
                "diagnostics_heartbeat",
                "native_environment",
                "browser_pane",
                "control_open",
                "control_send",
                "control_close",
                "external_url_open",
                "host_file_open",
                "host_media_open",
                "host_media_read",
                "host_media_close",
                "terminal_open",
                "terminal_send",
                "terminal_close",
                "agent_open",
                "agent_send",
                "agent_close",
                "notification_permission",
                "notification_show",
                "notification_dismiss",
                "deep_link_take",
                "servers_list",
                "server_add",
                "server_remove",
                "server_open",
                "launcher_open",
                "invitation_confirmed",
                "daemon_picker_open",
                "daemon_catalog_submit",
                "daemon_picker_list",
                "daemon_picker_select",
                "webview_process_metrics",
                "system_idle_ms",
                "app_update_check",
                "app_update_install",
            ])),
    )
    .expect("failed to build Stoa Desktop");
}
