//! Opens files of this computer's Host with this computer's apps. The hosted Web asks only for
//! Panes whose Host is this computer, and the app never runs code on its behalf: executables,
//! scripts and app bundles are shown in the file manager instead of opened.
use serde::Serialize;
use std::path::{Path, PathBuf};

use crate::i18n::Phrase;

/// Extensions the OS runs, installs or interprets rather than shows, on either platform.
#[rustfmt::skip]
const RUNS_CODE: &[&str] = &[
    // Windows programs, installers, scripts and shortcuts.
    "exe", "com", "scr", "pif", "cpl", "msi", "msp", "mst", "msc", "bat", "cmd", "ps1", "psm1",
    "psd1", "ps1xml", "vbs", "vbe", "js", "jse", "wsf", "wsh", "ws", "hta", "lnk", "url", "reg",
    "inf", "scf", "chm", "gadget", "application", "appref-ms", "settingcontent-ms", "jar", "appx",
    "msix", "appxbundle", "msixbundle", "appinstaller", "website", "diagcab", "theme",
    "themepack", "deskthemepack", "library-ms", "searchconnector-ms", "xll", "rdp",
    // macOS apps, installers and scripts.
    "app", "command", "tool", "terminal", "workflow", "action", "scpt", "scptd", "applescript",
    "osax", "prefpane", "pkg", "mpkg", "webloc", "inetloc", "fileloc", "dmg", "mobileconfig",
    // Interpreted scripts a default app may run.
    "sh", "bash", "zsh", "csh", "ksh", "fish", "py", "pyw", "pyc", "pl", "rb", "php", "lua", "tcl",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    Opened,
    Revealed,
}

/// The Host path a Pane names: absolute, or relative to the Pane's working directory.
pub(crate) fn resolve(
    cwd: Option<&str>,
    path: &str,
    home: Option<&Path>,
) -> Result<PathBuf, String> {
    let expand = |value: &str| -> Option<PathBuf> {
        if value == "~" {
            return home.map(Path::to_path_buf);
        }
        match value
            .strip_prefix("~/")
            .or_else(|| value.strip_prefix("~\\"))
        {
            Some(rest) => home.map(|home| home.join(rest)),
            None => Some(PathBuf::from(value)),
        }
    };
    let target = expand(path).ok_or(Phrase::HomeNotFound.text())?;
    let target = if target.is_absolute() {
        target
    } else {
        cwd.and_then(expand)
            .filter(|cwd| cwd.is_absolute())
            .ok_or(Phrase::FileLocationUnknown.text())?
            .join(target)
    };
    // The Host writes `/` on every platform; Explorer's `/select` needs Windows separators.
    #[cfg(windows)]
    let target = PathBuf::from(target.to_string_lossy().replace('/', "\\"));
    Ok(target)
}

/// The item a request names as the OS would open it: symlinks followed and names normalized,
/// so a link called `docs` to an app, or `setup.exe.`, is judged by its target.
pub(crate) fn locate(path: &Path) -> Result<(PathBuf, std::fs::Metadata), String> {
    let text = path.to_string_lossy();
    // Touching a network path already sends credentials to its server. Inspect both the input
    // path and every local symlink/junction target before `canonicalize` can follow one.
    if cfg!(windows) {
        if is_network_path(&text) {
            return Err(Phrase::NetworkFile.text().into());
        }
        reject_network_reparse_targets(path)?;
    }
    let target = std::fs::canonicalize(path).map_err(|_| Phrase::FileNotFound.text())?;
    let target = PathBuf::from(plain_path(&target.to_string_lossy())?);
    let metadata = std::fs::metadata(&target).map_err(|_| Phrase::FileNotFound.text())?;
    Ok((target, metadata))
}

/// Strips a Windows local verbatim drive prefix (`\\?\C:\...` or `\??\C:\...`) while leaving
/// UNC/device prefixes (`\\?\UNC\...`, `\??\UNC\...`, `\\server\share`) untouched.
fn strip_local_verbatim_drive(path: &str) -> Option<&str> {
    let rest = path
        .strip_prefix(r"\\?\")
        .or_else(|| path.strip_prefix(r"\??\"))?;
    let bytes = rest.as_bytes();
    if bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'\\' || bytes[2] == b'/')
    {
        Some(rest)
    } else {
        None
    }
}

pub(crate) fn is_network_path(path: &str) -> bool {
    if strip_local_verbatim_drive(path).is_some() {
        return false;
    }
    path.starts_with(r"\\") || path.starts_with("//") || path.starts_with(r"\??\")
}

/// Microsoft `IsReparseTagNameSurrogate` bit (`winnt.h`): set on symlinks, junctions and mount
/// points, clear on non-redirecting reparse points such as cloud placeholders.
#[cfg(any(windows, test))]
pub(crate) const REPARSE_TAG_NAME_SURROGATE: u32 = 0x2000_0000;

#[cfg(any(windows, test))]
pub(crate) fn is_name_surrogate_reparse_tag(tag: u32) -> bool {
    tag & REPARSE_TAG_NAME_SURROGATE != 0
}

/// Extracts a Windows drive root (`"C:\\"`) from a drive-letter or local verbatim drive path.
#[cfg(any(windows, test))]
fn windows_drive_root(path: &str) -> Option<String> {
    let candidate = strip_local_verbatim_drive(path).unwrap_or(path);
    let bytes = candidate.as_bytes();
    if bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'\\' || bytes[2] == b'/')
    {
        Some(format!("{}:\\", (bytes[0] as char).to_ascii_uppercase()))
    } else {
        None
    }
}

/// Rejects mapped network drives (`DRIVE_REMOTE`) before any filesystem metadata call touches them.
pub(crate) fn reject_remote_drive(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::Win32::Storage::FileSystem::GetDriveTypeW;
        use windows::core::PCWSTR;
        const DRIVE_REMOTE: u32 = 4;
        if let Some(root) = windows_drive_root(&path.to_string_lossy()) {
            let wide: Vec<u16> = root.encode_utf16().chain(std::iter::once(0)).collect();
            // SAFETY: `wide` is a valid NUL-terminated UTF-16 drive root string.
            let drive_type = unsafe { GetDriveTypeW(PCWSTR::from_raw(wide.as_ptr())) };
            if drive_type == DRIVE_REMOTE {
                return Err(Phrase::NetworkFile.text().into());
            }
        }
    }
    #[cfg(not(windows))]
    let _ = path;
    Ok(())
}

#[cfg(windows)]
fn windows_reparse_tag(path: &Path) -> Result<u32, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::FileSystem::{FindClose, FindFirstFileW, WIN32_FIND_DATAW};
    use windows::core::PCWSTR;

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut data = WIN32_FIND_DATAW::default();
    // SAFETY: `wide` is NUL-terminated and `data` is a valid out-pointer; handle is closed below.
    let handle = unsafe { FindFirstFileW(PCWSTR::from_raw(wide.as_ptr()), &mut data) }
        .map_err(|_| Phrase::FileNotFound.text().to_owned())?;
    // SAFETY: `handle` came from `FindFirstFileW`.
    let _ = unsafe { FindClose(handle) };
    Ok(data.dwReserved0)
}

/// Walks every path component using non-following `symlink_metadata` / `read_link` so a symlink,
/// NTFS junction or mapped network drive pointing to a network location is rejected before
/// `canonicalize` ever touches the network. Fails closed when a name-surrogate reparse point
/// cannot be inspected.
pub(crate) fn reject_network_reparse_targets(path: &Path) -> Result<(), String> {
    const MAX_SYMLINK_HOPS: usize = 40;
    let mut pending = path.to_path_buf();
    let mut hops = 0usize;

    'walk: loop {
        if is_network_path(&pending.to_string_lossy()) {
            return Err(Phrase::NetworkFile.text().into());
        }
        reject_remote_drive(&pending)?;
        let components: Vec<std::path::Component<'_>> = pending.components().collect();
        let mut current = PathBuf::new();

        for (index, component) in components.iter().enumerate() {
            match component {
                std::path::Component::Prefix(_) | std::path::Component::RootDir => {
                    current.push(component.as_os_str());
                    continue;
                }
                std::path::Component::CurDir => continue,
                std::path::Component::ParentDir => {
                    current.pop();
                    continue;
                }
                std::path::Component::Normal(part) => current.push(part),
            }
            let Ok(meta) = std::fs::symlink_metadata(&current) else {
                return Err(Phrase::FileNotFound.text().into());
            };
            #[cfg(windows)]
            let is_name_surrogate = {
                use std::os::windows::fs::MetadataExt;
                use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
                if meta.file_type().is_symlink() {
                    true
                } else if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
                    let tag = windows_reparse_tag(&current)?;
                    is_name_surrogate_reparse_tag(tag)
                } else {
                    false
                }
            };
            #[cfg(not(windows))]
            let is_name_surrogate = meta.file_type().is_symlink();

            if !is_name_surrogate {
                continue;
            }
            // Fail closed: a symlink or junction whose target cannot be read must never fall
            // through to `canonicalize`.
            let link_target =
                std::fs::read_link(&current).map_err(|_| Phrase::FileNotFound.text().to_owned())?;
            let target_text = link_target.to_string_lossy();
            if is_network_path(&target_text) {
                return Err(Phrase::NetworkFile.text().into());
            }
            hops += 1;
            if hops > MAX_SYMLINK_HOPS {
                return Err(Phrase::FileNotFound.text().into());
            }
            let normalized_target = strip_local_verbatim_drive(&target_text)
                .map_or_else(|| link_target.clone(), PathBuf::from);
            let mut next = if normalized_target.is_absolute() {
                normalized_target
            } else {
                current
                    .parent()
                    .unwrap_or_else(|| Path::new(""))
                    .join(normalized_target)
            };
            for rest in &components[index + 1..] {
                next.push(rest.as_os_str());
            }
            pending = next;
            continue 'walk;
        }
        return Ok(());
    }
}

/// Windows canonical paths are verbatim (`\\?\C:\...`), which Explorer does not accept.
pub(crate) fn plain_path(path: &str) -> Result<String, String> {
    if is_network_path(path) {
        return Err(Phrase::NetworkFile.text().into());
    }
    Ok(strip_local_verbatim_drive(path).unwrap_or(path).to_owned())
}

/// Whether opening `path` with its default app would run code.
pub(crate) fn runs_code(path: &Path, metadata: &std::fs::Metadata) -> bool {
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase);
    if extension.is_some_and(|extension| RUNS_CODE.contains(&extension.as_str())) {
        return true;
    }
    // macOS launches any bundle folder, whatever its name.
    if metadata.is_dir() && path.join("Contents/Info.plist").exists() {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.is_file() && metadata.permissions().mode() & 0o111 != 0 {
            return true;
        }
    }
    false
}

/// A folder opens in the file manager; a file opens unless it would run code.
pub(crate) fn action(path: &Path, metadata: &std::fs::Metadata, reveal: bool) -> Action {
    if reveal || runs_code(path, metadata) {
        Action::Revealed
    } else {
        Action::Opened
    }
}

/// `generate_handler!` names the command by this module's path, where `#[tauri::command]` also
/// defines its handler macros.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(crate) mod platform {
    use super::*;
    use serde::Deserialize;
    use std::process::Command;

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct HostFileRequest {
        #[serde(default)]
        cwd: Option<String>,
        path: String,
        reveal: bool,
    }

    #[tauri::command]
    pub async fn host_file_open(
        webview: tauri::Webview,
        request: HostFileRequest,
    ) -> Result<Action, String> {
        // Only the Server this computer's Daemon uses names its files; another Server's page
        // may not open anything on this computer.
        let local = crate::platform::load_local_daemon()
            .map_err(|_| Phrase::HostSettingsUnreadable.text())?;
        if !webview
            .url()
            .is_ok_and(|url| crate::origin::is_local_daemon_page(&url, &local.server_url))
        {
            return Err(Phrase::FilesOnlyFromLocalServer.text().into());
        }
        let home = directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_owned());
        let path = resolve(request.cwd.as_deref(), &request.path, home.as_deref())?;
        let (path, metadata) = locate(&path)?;
        let action = action(&path, &metadata, request.reveal);
        tokio::task::spawn_blocking(move || match action {
            Action::Opened => open(&path),
            Action::Revealed => reveal(&path),
        })
        .await
        .map_err(|error| error.to_string())??;
        Ok(action)
    }

    #[cfg(target_os = "macos")]
    fn open(path: &Path) -> Result<(), String> {
        run(Command::new("open").arg(path), Phrase::NoAppForFile.text())
    }

    #[cfg(target_os = "macos")]
    fn reveal(path: &Path) -> Result<(), String> {
        run(
            Command::new("open").arg("-R").arg(path),
            Phrase::RevealFailed.text(),
        )
    }

    #[cfg(target_os = "macos")]
    fn run(command: &mut Command, failure: &str) -> Result<(), String> {
        let status = command.status().map_err(|error| error.to_string())?;
        status.success().then_some(()).ok_or_else(|| failure.into())
    }

    // Explorer reports a non-zero exit code even when it succeeds, so only a failed start counts.
    // Explorer splits an unquoted argument at commas, so always quote the path.
    #[cfg(target_os = "windows")]
    fn open(path: &Path) -> Result<(), String> {
        use std::os::windows::process::CommandExt;
        Command::new("explorer.exe")
            .raw_arg(format!("\"{}\"", path.display()))
            .spawn()
            .map(drop)
            .map_err(|error| error.to_string())
    }

    #[cfg(target_os = "windows")]
    fn reveal(path: &Path) -> Result<(), String> {
        use std::os::windows::process::CommandExt;
        Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{}\"", path.display()))
            .spawn()
            .map(drop)
            .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_network_and_verbatim_paths() {
        assert!(is_network_path(r"\\server\share\clip.mp4"));
        assert!(is_network_path("//server/share/clip.mp4"));
        assert!(is_network_path(r"\\?\UNC\server\share\clip.mp4"));
        assert!(is_network_path(r"\??\UNC\server\share\clip.mp4"));
        assert!(is_network_path(r"\\.\UNC\server\share\clip.mp4"));
        assert!(!is_network_path(r"C:\work\clip.mp4"));
        assert!(!is_network_path(r"\\?\C:\work\clip.mp4"));
        assert!(!is_network_path(r"\??\C:\work\clip.mp4"));
        assert_eq!(
            plain_path(r"\\?\C:\work\a,b.pdf").unwrap(),
            r"C:\work\a,b.pdf"
        );
        assert_eq!(
            plain_path("/Users/me/clip.mp4").unwrap(),
            "/Users/me/clip.mp4"
        );
        assert!(plain_path(r"\\?\UNC\server\share\clip.mp4").is_err());
        assert!(plain_path(r"\??\UNC\server\share\clip.mp4").is_err());
        assert_eq!(
            windows_drive_root(r"c:\work\clip.mp4").as_deref(),
            Some(r"C:\")
        );
        assert_eq!(
            windows_drive_root(r"\\?\d:\work\clip.mp4").as_deref(),
            Some(r"D:\")
        );
        assert_eq!(windows_drive_root("/Users/me/clip.mp4"), None);
        assert!(is_name_surrogate_reparse_tag(0xA000_000C)); // IO_REPARSE_TAG_SYMLINK
        assert!(is_name_surrogate_reparse_tag(0xA000_0003)); // IO_REPARSE_TAG_MOUNT_POINT
        assert!(!is_name_surrogate_reparse_tag(0x9000_001A)); // IO_REPARSE_TAG_CLOUD

        #[cfg(unix)]
        {
            let dir = std::env::temp_dir()
                .join(format!("stoa-host-files-reparse-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let link = dir.join("share.mp4");
            std::os::unix::fs::symlink(r"\\server\share\clip.mp4", &link).unwrap();
            assert_eq!(
                reject_network_reparse_targets(&link).unwrap_err(),
                Phrase::NetworkFile.text()
            );
            let nt_link = dir.join("nt-share.mp4");
            std::os::unix::fs::symlink(r"\??\UNC\server\share\clip.mp4", &nt_link).unwrap();
            assert_eq!(
                reject_network_reparse_targets(&nt_link).unwrap_err(),
                Phrase::NetworkFile.text()
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn pane_paths_resolve_against_the_working_directory_and_home() {
        let home = Path::new("/Users/me");
        assert_eq!(
            resolve(Some("/work"), "media/clip.mp4", Some(home)).unwrap(),
            Path::new("/work/media/clip.mp4")
        );
        assert_eq!(
            resolve(Some("/work"), "/tmp/clip.mp4", Some(home)).unwrap(),
            Path::new("/tmp/clip.mp4")
        );
        assert_eq!(
            resolve(Some("~/work"), "clip.mp4", Some(home)).unwrap(),
            Path::new("/Users/me/work/clip.mp4")
        );
        assert_eq!(resolve(None, "~", Some(home)).unwrap(), home);
        assert!(resolve(None, "clip.mp4", Some(home)).is_err());
        assert!(resolve(Some("relative"), "clip.mp4", Some(home)).is_err());
        assert!(resolve(None, "~/clip.mp4", None).is_err());
    }

    #[test]
    fn files_that_would_run_code_are_revealed_instead_of_opened() {
        let directory =
            std::env::temp_dir().join(format!("stoa-host-files-{}", std::process::id()));
        std::fs::create_dir_all(directory.join("Tool.app")).unwrap();
        let write = |name: &str| {
            let path = directory.join(name);
            std::fs::write(&path, b"x").unwrap();
            path
        };
        let check = |path: &Path, reveal: bool| {
            let (target, metadata) = locate(path).unwrap();
            action(&target, &metadata, reveal)
        };
        for name in ["clip.mp4", "Report.PDF", "notes.md", "archive.zip"] {
            assert_eq!(check(&write(name), false), Action::Opened, "{name}");
            assert_eq!(check(&write(name), true), Action::Revealed, "{name}");
        }
        for name in [
            "setup.EXE",
            "run.command",
            "install.ps1",
            "build.sh",
            "tool.py",
            "x.lnk",
        ] {
            assert_eq!(check(&write(name), false), Action::Revealed, "{name}");
        }
        // An app bundle is a folder macOS launches, unlike an ordinary folder.
        assert_eq!(check(&directory.join("Tool.app"), false), Action::Revealed);
        std::fs::create_dir_all(directory.join("Renamed/Contents")).unwrap();
        write("Renamed/Contents/Info.plist");
        assert_eq!(check(&directory.join("Renamed"), false), Action::Revealed);
        assert_eq!(check(&directory, false), Action::Opened);
        // A link is judged by what it points to.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(directory.join("Tool.app"), directory.join("docs")).unwrap();
            std::os::unix::fs::symlink(directory.join("build.sh"), directory.join("notes.md.link"))
                .unwrap();
            assert_eq!(check(&directory.join("docs"), false), Action::Revealed);
            assert_eq!(
                check(&directory.join("notes.md.link"), false),
                Action::Revealed
            );
        }
        assert!(locate(&directory.join("missing.mp4")).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let binary = write("server");
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(check(&binary, false), Action::Revealed);
        }
        std::fs::remove_dir_all(directory).unwrap();
    }
}
