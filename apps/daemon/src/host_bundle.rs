//! The app bundles the macOS Host processes run from (`config::HostBundle`): the Daemon, the
//! Terminal Host and each Agent Host slot.
//!
//! macOS identifies a program that launchd runs from a bare path by that path, so the Daemon, the
//! Terminal Host and each Agent Host slot, each a copy of the binary at a path of its own, needed
//! their own approval of every privacy permission. It identifies a bundled program by its bundle
//! identifier and designated requirement instead. Every Host bundle carries one identifier,
//! `files::HOST_IDENTIFIER`, and is signed by one local identity (`files::sign_host_bundle`), so a
//! permission granted to any of them holds for all, in every slot and every later build. What a
//! Host starts, an agent, a shell or a Git process, is attributed to it.
//!
//! A running Host keeps the files it started from: a new bundle is swapped into place
//! (`install`), and a Host runs it once it restarts. The Daemon does when the next install or
//! upgrade restarts it, an Agent Host slot when it is next refreshed, and the Terminal Host when
//! launchd next loads its job, at login or an explicit restart of every Host.

use std::{
    fs,
    path::{Path, PathBuf},
};

use crate::{
    config::{HostBundle, Paths},
    error::{DaemonError, DaemonResult},
    files::HOST_IDENTIFIER,
    update::copy_executable,
};

const ICON_FILE: &str = "icon.icns";
const ICON: &[u8] = include_bytes!("../../desktop/src-tauri/icons/icon.icns");

/// The explanation a permission dialog shows under its question. macOS refuses some permissions,
/// such as controlling another app, to a bundle that gives none.
fn purpose(kind: HostBundle) -> &'static str {
    match kind {
        HostBundle::Daemon => {
            "Stoa uses this to show, search and download the files and Git repositories you open in it."
        }
        HostBundle::Agent => "Agents you run in Stoa use this to do what you ask them.",
        HostBundle::Terminal => {
            "Programs you run in a Stoa terminal use this to do what you ask them."
        }
    }
}

/// The permissions a Host's processes may ask for, each with `purpose`.
const PURPOSE_KEYS: &[&str] = &[
    "NSDesktopFolderUsageDescription",
    "NSDocumentsFolderUsageDescription",
    "NSDownloadsFolderUsageDescription",
    "NSRemovableVolumesUsageDescription",
    "NSNetworkVolumesUsageDescription",
    "NSAppleEventsUsageDescription",
    "NSSystemAdministrationUsageDescription",
    "NSLocalNetworkUsageDescription",
    "NSCameraUsageDescription",
    "NSMicrophoneUsageDescription",
    "NSContactsUsageDescription",
    "NSCalendarsUsageDescription",
    "NSCalendarsFullAccessUsageDescription",
    "NSRemindersUsageDescription",
    "NSRemindersFullAccessUsageDescription",
    "NSPhotoLibraryUsageDescription",
    "NSLocationUsageDescription",
    "NSSpeechRecognitionUsageDescription",
    "NSBluetoothAlwaysUsageDescription",
];

/// The bundle's `Info.plist`: one identity, display name and icon for every Host, and the version
/// of the Daemon that made it.
fn info_plist(kind: HostBundle, version: &str) -> String {
    let name = HostBundle::NAME;
    let purpose = purpose(kind);
    let purposes = PURPOSE_KEYS
        .iter()
        .map(|key| format!("<key>{key}</key><string>{purpose}</string>"))
        .collect::<String>();
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>{HOST_IDENTIFIER}</string><key>CFBundleName</key><string>{name}</string><key>CFBundleDisplayName</key><string>{name}</string><key>CFBundleIconFile</key><string>{ICON_FILE}</string><key>CFBundleExecutable</key><string>{}</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleInfoDictionaryVersion</key><string>6.0</string><key>CFBundleShortVersionString</key><string>{version}</string><key>CFBundleVersion</key><string>{version}</string><key>LSUIElement</key><true/>{purposes}</dict></plist>\n",
        kind.executable(),
    )
}

/// Puts a bundle of `source`, signed by `sign`, at `bundle` in place of what was there. The bundle
/// is made beside it and swapped into place in one step, so the path a launchd job names never
/// goes missing, and a Host still running from the one it replaces keeps its files.
pub(crate) fn install(
    kind: HostBundle,
    source: &Path,
    bundle: &Path,
    sign: impl FnOnce(&Path) -> DaemonResult<()>,
) -> DaemonResult<()> {
    let directory = bundle
        .parent()
        .ok_or_else(|| DaemonError::installation("a Host bundle has no directory"))?;
    fs::create_dir_all(directory)?;
    let unique = format!("{}-{:016x}", std::process::id(), rand::random::<u64>());
    let staging = RemovedOnDrop(directory.join(format!(".{}-{unique}.app", HostBundle::NAME)));
    let executable = kind.executable_in(&staging.0);
    fs::create_dir_all(executable.parent().unwrap_or(&staging.0))?;
    copy_executable(source, &executable)?;
    let resources = staging.0.join("Contents/Resources");
    fs::create_dir_all(&resources)?;
    fs::write(resources.join(ICON_FILE), ICON)?;
    fs::write(
        staging.0.join("Contents/Info.plist"),
        info_plist(kind, crate::DAEMON_VERSION),
    )?;
    sign(&staging.0)?;
    // Afterwards the staging path holds the bundle replaced, which goes with it.
    swap(&staging.0, bundle)
}

/// Swaps two directories in one step (`renamex_np` with `RENAME_SWAP`), or renames `from` to `to`
/// where nothing is there yet. A volume that cannot swap has the old bundle moved aside first.
fn swap(from: &Path, to: &Path) -> DaemonResult<()> {
    use std::os::unix::ffi::OsStrExt;

    let cstring = |path: &Path| {
        std::ffi::CString::new(path.as_os_str().as_bytes())
            .map_err(|_| DaemonError::installation("a Host bundle path contains a NUL byte"))
    };
    let (source, destination) = (cstring(from)?, cstring(to)?);
    // SAFETY: both are NUL-terminated paths that outlive the call.
    if unsafe { libc::renamex_np(source.as_ptr(), destination.as_ptr(), libc::RENAME_SWAP) } == 0 {
        return Ok(());
    }
    let error = std::io::Error::last_os_error();
    if !to.exists() {
        fs::rename(from, to)?;
        return Ok(());
    }
    if error.raw_os_error() != Some(libc::ENOTSUP) {
        return Err(error.into());
    }
    let replaced = from.with_extension("replaced");
    fs::rename(to, &replaced)?;
    if let Err(error) = fs::rename(from, to) {
        fs::rename(&replaced, to)?;
        return Err(error.into());
    }
    fs::rename(&replaced, from)?;
    Ok(())
}

/// Puts a bundle of `source` at `bundle`, signed with the identity every Host bundle shares.
pub(crate) fn install_signed(kind: HostBundle, source: &Path, bundle: &Path) -> DaemonResult<()> {
    install(kind, source, bundle, |staged| {
        if !crate::files::sign_host_bundle(staged)? {
            tracing::warn!(
                "macOS has no local code-signing identity; the Host is signed ad hoc and its permissions need approval again for each new version"
            );
        }
        Ok(())
    })
}

/// Puts `source` in the Daemon's bundle, which the Daemon service runs once it is there.
pub(crate) fn install_daemon(paths: &Paths, source: &Path) -> DaemonResult<()> {
    install_signed(HostBundle::Daemon, source, &paths.daemon_bundle())
}

/// The outgoing updater may have assembled the bundle using previous metadata. Refresh it for
/// Launch Services and future launches without restarting the service.
pub(crate) fn ensure_daemon_presentation(paths: &Paths) -> DaemonResult<()> {
    let bundle = paths.daemon_bundle();
    if !has_current_presentation(&bundle) {
        install_daemon(paths, &HostBundle::Daemon.executable_in(&bundle))?;
    }
    Ok(())
}

fn has_current_presentation(bundle: &Path) -> bool {
    let name = HostBundle::NAME;
    fs::read_to_string(bundle.join("Contents/Info.plist")).is_ok_and(|plist| {
        plist.contains(&format!(
            "<key>CFBundleDisplayName</key><string>{name}</string>"
        )) && plist.contains(&format!(
            "<key>CFBundleIconFile</key><string>{ICON_FILE}</string>"
        ))
    }) && fs::read(bundle.join("Contents/Resources").join(ICON_FILE)).is_ok_and(|icon| icon == ICON)
}

/// Gives the Terminal Host its current bundle presentation and signing identity. It keeps the
/// existing executable build, or uses `source` on a fresh installation. Only an explicit restart
/// of every Host replaces the Terminal Host's build.
pub(crate) fn ensure_terminal_host(paths: &Paths, source: &Path, resign: bool) -> DaemonResult<()> {
    match terminal_host_source(paths, source, resign) {
        Some(source) => install_signed(HostBundle::Terminal, &source, &paths.terminal_bundle()),
        None => Ok(()),
    }
}

/// What `ensure_terminal_host` makes the Terminal Host's bundle of, if anything.
fn terminal_host_source(paths: &Paths, source: &Path, resign: bool) -> Option<PathBuf> {
    let program = &paths.terminal_binary;
    if program.is_file() {
        (resign || !has_current_presentation(&paths.terminal_bundle())).then(|| program.clone())
    } else {
        Some(source.to_path_buf())
    }
}

/// Where a refresh keeps the bundle the slot ran until the new Host has come up.
fn previous_bundle(paths: &Paths, slot: usize) -> PathBuf {
    paths.agent_slot_bundle(slot).with_extension("previous")
}

/// Before a refresh, moves the slot's bundle aside, so a Host that does not come up gives way to
/// it. Returns whether there is a bundle to go back to.
pub(crate) fn set_aside(paths: &Paths, slot: usize) -> DaemonResult<bool> {
    let (bundle, previous) = (paths.agent_slot_bundle(slot), previous_bundle(paths, slot));
    if bundle.exists() {
        remove_dir(&previous)?;
        fs::rename(&bundle, &previous)?;
        return Ok(true);
    }
    // A refresh that ended half-way left its predecessor aside.
    Ok(previous.exists())
}

/// After a refresh failed, puts the bundle set aside back in place of the new one.
pub(crate) fn restore(paths: &Paths, slot: usize) -> DaemonResult<()> {
    let (bundle, previous) = (paths.agent_slot_bundle(slot), previous_bundle(paths, slot));
    remove_dir(&bundle)?;
    if previous.exists() {
        fs::rename(&previous, &bundle)?;
    }
    Ok(())
}

/// After the slot's Host came up from its new bundle, removes the one set aside.
pub(crate) fn remove_previous(paths: &Paths, slot: usize) {
    if let Err(error) = remove_dir(&previous_bundle(paths, slot)) {
        tracing::warn!(slot, %error, "What an Agent Host slot ran before could not be removed");
    }
}

fn remove_dir(path: &Path) -> DaemonResult<()> {
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// A directory removed when it goes out of scope, unless it was renamed away first.
struct RemovedOnDrop(std::path::PathBuf);

impl Drop for RemovedOnDrop {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    fn root() -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "stoa-host-bundle-{}",
            uuid::Uuid::now_v7().simple()
        ));
        fs::create_dir_all(&root).unwrap();
        root
    }

    /// Ad hoc, so the test needs no signing identity and leaves the Keychain alone.
    fn sign_ad_hoc(bundle: &Path) -> DaemonResult<()> {
        let output = std::process::Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", "-", "--identifier", HOST_IDENTIFIER])
            .arg(bundle)
            .output()?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(())
    }

    fn write_executable(path: &Path, bytes: &[u8]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn every_host_bundle_shares_the_identifier_name_and_icon() {
        for (kind, executable, purpose) in [
            (
                HostBundle::Daemon,
                "stoa",
                "Stoa uses this to show, search and download",
            ),
            (
                HostBundle::Agent,
                "stoa-agent-host",
                "Agents you run in Stoa use this",
            ),
            (
                HostBundle::Terminal,
                "stoa-terminal-host",
                "Programs you run in a Stoa terminal use this",
            ),
        ] {
            let plist = info_plist(kind, "0.2.215");
            for expected in [
                format!("<key>CFBundleIdentifier</key><string>{HOST_IDENTIFIER}</string>"),
                "<key>CFBundleName</key><string>Stoa Daemon</string>".to_owned(),
                "<key>CFBundleDisplayName</key><string>Stoa Daemon</string>".to_owned(),
                format!("<key>CFBundleExecutable</key><string>{executable}</string>"),
                "<key>CFBundlePackageType</key><string>APPL</string>".to_owned(),
                "<key>CFBundleShortVersionString</key><string>0.2.215</string>".to_owned(),
                "<key>CFBundleVersion</key><string>0.2.215</string>".to_owned(),
                "<key>LSUIElement</key><true/>".to_owned(),
                format!("<key>NSDocumentsFolderUsageDescription</key><string>{purpose}"),
                format!("<key>NSAppleEventsUsageDescription</key><string>{purpose}"),
            ] {
                assert!(plist.contains(&expected), "{expected}");
            }
            // `plutil` reads it as a property list with every key once.
            let root = root();
            let file = root.join("Info.plist");
            fs::write(&file, &plist).unwrap();
            let output = std::process::Command::new("/usr/bin/plutil")
                .args(["-convert", "json", "-o", "-"])
                .arg(&file)
                .output()
                .unwrap();
            assert!(output.status.success());
            let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            assert_eq!(json["CFBundleIdentifier"], HOST_IDENTIFIER);
            assert_eq!(json["CFBundleIconFile"], "icon.icns");
            assert_eq!(json["LSUIElement"], true);
            assert_eq!(
                json.as_object().unwrap().len(),
                10 + PURPOSE_KEYS.len(),
                "{json}"
            );
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn a_bundle_is_put_in_place_whole_and_signed() {
        let root = root();
        let source = root.join("stoa");
        fs::copy("/usr/bin/true", &source).unwrap();
        let kind = HostBundle::Terminal;
        let bundle = root.join("terminal-host").join(HostBundle::FILE_NAME);
        install(kind, &source, &bundle, sign_ad_hoc).unwrap();
        assert_eq!(
            fs::read(bundle.join("Contents/Resources/icon.icns")).unwrap(),
            ICON
        );
        assert!(has_current_presentation(&bundle));
        let executable = kind.executable_in(&bundle);
        assert!(
            std::process::Command::new(&executable)
                .status()
                .unwrap()
                .success()
        );
        let output = std::process::Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict"])
            .arg(&bundle)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let output = std::process::Command::new("/usr/bin/codesign")
            .args(["--display", "--verbose=2"])
            .arg(&bundle)
            .output()
            .unwrap();
        let details = String::from_utf8_lossy(&output.stderr);
        assert!(details.contains(&format!("Identifier={HOST_IDENTIFIER}")));
        let entries = format!("Info.plist entries={}", 10 + PURPOSE_KEYS.len());
        assert!(details.contains(&entries), "{details}");
        // Another build replaces it; a signing failure leaves the one in place alone.
        fs::copy("/usr/bin/false", &source).unwrap();
        assert!(
            install(kind, &source, &bundle, |_| Err(DaemonError::installation(
                "no"
            )))
            .is_err()
        );
        assert!(
            std::process::Command::new(&executable)
                .status()
                .unwrap()
                .success()
        );
        // A process still running the bundle it replaces keeps reading its files.
        let before = fs::read(&executable).unwrap();
        let mut running = fs::File::open(&executable).unwrap();
        install(kind, &source, &bundle, sign_ad_hoc).unwrap();
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut running, &mut bytes).unwrap();
        assert_eq!(bytes, before);
        assert_ne!(fs::read(&executable).unwrap(), before);
        assert!(
            !std::process::Command::new(&executable)
                .status()
                .unwrap()
                .success()
        );
        // Nothing staged is left beside the bundle.
        let names = fs::read_dir(bundle.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect::<Vec<_>>();
        assert_eq!(names, [HostBundle::FILE_NAME]);
        fs::remove_dir_all(root).unwrap();
    }

    /// The Daemon service runs its bundle, and the Terminal Host's bundle keeps the build it ran.
    #[test]
    fn the_daemon_and_the_terminal_host_run_their_bundles() {
        let root = root();
        let paths = Paths::from_root(root.clone()).unwrap();
        write_executable(&paths.binary, b"new build");
        install(
            HostBundle::Daemon,
            &paths.binary,
            &paths.daemon_bundle(),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(
            paths.daemon_program(),
            root.join("state/daemon-service/Stoa Daemon.app/Contents/MacOS/stoa")
        );
        // The standalone installation and update source remains available.
        assert_eq!(fs::read(&paths.binary).unwrap(), b"new build");

        // A Host that never ran a Terminal Host gets one of the installing build.
        assert_eq!(
            terminal_host_source(&paths, &paths.binary, false),
            Some(paths.binary.clone())
        );
        write_executable(&paths.binary, b"running build");
        install(
            HostBundle::Terminal,
            &paths.binary,
            &paths.terminal_bundle(),
            |_| Ok(()),
        )
        .unwrap();
        assert_eq!(
            paths.terminal_binary,
            root.join("state/terminal-host/Stoa Daemon.app/Contents/MacOS/stoa-terminal-host")
        );
        write_executable(&paths.binary, b"newer build");
        // A bundle it has stays until an explicit restart of every Host replaces it; an install
        // signs it again, of its own build.
        assert_eq!(terminal_host_source(&paths, &paths.binary, false), None);
        assert_eq!(
            terminal_host_source(&paths, &paths.binary, true),
            Some(paths.terminal_binary.clone())
        );
        fs::remove_file(paths.terminal_bundle().join("Contents/Resources/icon.icns")).unwrap();
        assert_eq!(
            terminal_host_source(&paths, &paths.binary, false),
            Some(paths.terminal_binary.clone())
        );
        assert_eq!(fs::read(&paths.terminal_binary).unwrap(), b"running build");
        fs::remove_dir_all(root).unwrap();
    }

    /// A refresh that does not come up gives way to the bundle before it, and one that does
    /// leaves only its own bundle.
    #[test]
    fn a_slot_keeps_its_bundle_until_the_new_host_is_ready() {
        let root = root();
        let paths = Paths::from_root(root.clone()).unwrap();
        let source = root.join("bin/stoa");
        let refresh = |slot: usize, comes_up: bool| {
            let restorable = set_aside(&paths, slot).unwrap();
            install(
                HostBundle::Agent,
                &source,
                &paths.agent_slot_bundle(slot),
                |_| Ok(()),
            )
            .unwrap();
            if comes_up {
                remove_previous(&paths, slot);
            } else if restorable {
                restore(&paths, slot).unwrap();
            }
        };
        let names = |slot: usize| {
            let mut names = fs::read_dir(paths.agent_slot_dir(slot))
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect::<Vec<_>>();
            names.sort();
            names
        };

        write_executable(&source, b"new build");
        refresh(1, true);
        assert_eq!(
            paths.agent_slot_binary(1),
            paths
                .agent_slot_endpoint(1)
                .join("Stoa Daemon.app/Contents/MacOS/stoa-agent-host")
        );
        assert_eq!(fs::read(paths.agent_slot_binary(1)).unwrap(), b"new build");
        assert_eq!(names(1), ["Stoa Daemon.app"]);

        write_executable(&source, b"newer build");
        refresh(1, false);
        assert_eq!(fs::read(paths.agent_slot_binary(1)).unwrap(), b"new build");
        assert_eq!(names(1), ["Stoa Daemon.app"]);
        refresh(1, true);
        assert_eq!(
            fs::read(paths.agent_slot_binary(1)).unwrap(),
            b"newer build"
        );
        assert_eq!(names(1), ["Stoa Daemon.app"]);

        // The first slot keeps its bundle in its own directory, not in the state directory it
        // listens in.
        refresh(0, true);
        assert_eq!(names(0), ["Stoa Daemon.app"]);
        assert_eq!(paths.agent_slot_binary(0), paths.agent_binary);
        assert_eq!(paths.agent_slot_endpoint(0), paths.state_dir);

        // A refresh that stopped after setting the bundle aside still finds it.
        assert!(set_aside(&paths, 1).unwrap());
        assert!(!paths.agent_slot_bundle(1).exists());
        assert!(set_aside(&paths, 1).unwrap());
        restore(&paths, 1).unwrap();
        assert_eq!(
            fs::read(paths.agent_slot_binary(1)).unwrap(),
            b"newer build"
        );
        // A slot that never ran anything has nothing to go back to.
        assert!(!set_aside(&paths, 3).unwrap());
        fs::remove_dir_all(root).unwrap();
    }
}
