//! Adds the installed Daemon's `stoa` command to the user's shell PATH.

use crate::{config::Paths, error::DaemonResult};

/// Detect conflicts before registration, binary replacement or service changes.
pub fn check(_paths: &Paths) -> DaemonResult<()> {
    #[cfg(target_os = "macos")]
    unix_alias::check(
        &_paths.bundled_daemon_binary(),
        &_paths.binary,
        &alias_path()?,
    )?;
    Ok(())
}

pub fn install(_paths: &Paths) -> DaemonResult<()> {
    #[cfg(target_os = "macos")]
    {
        let alias = alias_path()?;
        unix_alias::install(&_paths.bundled_daemon_binary(), &_paths.binary, &alias)?;
        let parent = alias.parent().expect("alias has a parent");
        let in_path = crate::env::path()
            .is_some_and(|value| std::env::split_paths(&value).any(|path| path == parent));
        if !in_path {
            eprintln!(
                "Stoa shell command installed at {}. Add ~/.local/bin to your shell PATH:\n  export PATH=\"$HOME/.local/bin:$PATH\"\nPersist this in your shell configuration to use stoa in future terminals.",
                alias.display()
            );
        }
    }
    #[cfg(windows)]
    windows_path::install(&_paths.binary)?;
    Ok(())
}

/// Removes the shell command when purging removes what it points to. An absent command, or one
/// the user put there, is left alone.
#[cfg(target_os = "macos")]
pub(crate) fn remove_command(paths: &Paths) -> DaemonResult<()> {
    unix_alias::remove(
        &paths.bundled_daemon_binary(),
        &paths.binary,
        &alias_path()?,
    )
}

#[cfg(any(windows, test))]
fn append_windows_path(current: &str, entry: &str) -> Option<String> {
    let normalize = |value: &str| {
        value
            .trim()
            .trim_matches('"')
            .trim_end_matches(['\\', '/'])
            .replace('/', "\\")
            .to_lowercase()
    };
    let expected = normalize(entry);
    if current
        .split(';')
        .filter(|value| !value.trim().is_empty())
        .any(|value| normalize(value) == expected)
    {
        return None;
    }
    Some(if current.is_empty() || current.ends_with(';') {
        format!("{current}{entry}")
    } else {
        format!("{current};{entry}")
    })
}

#[cfg(windows)]
mod windows_path {
    use std::{ffi::OsStr, os::windows::ffi::OsStrExt, path::Path};

    use windows_sys::Win32::UI::WindowsAndMessaging::{
        HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE,
    };
    use winreg::{
        RegKey,
        enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_EXPAND_SZ, REG_SZ},
        types::{FromRegValue, ToRegValue},
    };

    use crate::error::{DaemonError, DaemonResult};

    pub(super) fn install(binary: &Path) -> DaemonResult<()> {
        let directory = binary
            .parent()
            .ok_or_else(|| DaemonError::installation("Windows CLI path has no parent directory"))?
            .to_string_lossy()
            .into_owned();
        if directory.contains(';') || directory.contains('"') {
            return Err(DaemonError::installation(
                "Windows CLI path contains unsupported PATH characters",
            ));
        }
        let root = RegKey::predef(HKEY_CURRENT_USER);
        let (environment, _) =
            root.create_subkey_with_flags("Environment", KEY_READ | KEY_WRITE)?;
        let (current, value_type) = match environment.get_raw_value("Path") {
            Ok(value) if matches!(value.vtype, REG_SZ | REG_EXPAND_SZ) => {
                (String::from_reg_value(&value)?, value.vtype)
            }
            Ok(_) => {
                return Err(DaemonError::installation(
                    "Windows user PATH has an unsupported registry type",
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                (String::new(), REG_EXPAND_SZ)
            }
            Err(error) => return Err(error.into()),
        };
        let Some(updated) = super::append_windows_path(&current, &directory) else {
            return Ok(());
        };
        let mut value = updated.to_reg_value();
        value.vtype = value_type;
        environment.set_raw_value("Path", &value)?;
        broadcast_environment_change();
        Ok(())
    }

    fn broadcast_environment_change() {
        let environment = OsStr::new("Environment")
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        let mut result = 0;
        let sent = unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                0,
                environment.as_ptr() as isize,
                SMTO_ABORTIFHUNG,
                5_000,
                &mut result,
            )
        };
        if sent == 0 {
            eprintln!(
                "Warning: Windows user PATH was updated, but the environment change broadcast failed. New sign-in sessions will still receive it."
            );
        }
    }
}

#[cfg(target_os = "macos")]
fn alias_path() -> DaemonResult<std::path::PathBuf> {
    let base = directories::BaseDirs::new().ok_or_else(|| {
        crate::error::DaemonError::installation("user directories are unavailable")
    })?;
    Ok(base.home_dir().join(".local/bin/stoa"))
}

#[cfg(any(target_os = "macos", all(unix, test)))]
mod unix_alias {
    use crate::error::{DaemonError, DaemonResult};
    use std::{fs, os::unix::fs::symlink, path::Path};

    pub(super) fn check(binary: &Path, previous: &Path, alias: &Path) -> DaemonResult<()> {
        match fs::symlink_metadata(alias) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
            Ok(_) if points_to(alias, binary)? || points_to(alias, previous)? => Ok(()),
            Ok(_) => Err(conflict(binary, alias)),
        }
    }

    pub(super) fn install(binary: &Path, previous: &Path, alias: &Path) -> DaemonResult<()> {
        fs::create_dir_all(
            alias
                .parent()
                .ok_or_else(|| DaemonError::installation("shell command path has no parent"))?,
        )?;
        match symlink(binary, alias) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                retarget(previous, binary, alias)?;
                if points_to(alias, binary)? {
                    Ok(())
                } else {
                    Err(conflict(binary, alias))
                }
            }
            Err(error) => Err(error.into()),
        }
    }

    pub(super) fn retarget(previous: &Path, binary: &Path, alias: &Path) -> DaemonResult<()> {
        if !points_to(alias, previous)? {
            return Ok(());
        }
        let staged = alias.with_extension(format!("tmp-{}", uuid::Uuid::now_v7()));
        symlink(binary, &staged)?;
        let result = (|| {
            if points_to(alias, previous)? {
                fs::rename(&staged, alias)?;
            }
            Ok(())
        })();
        let _ = fs::remove_file(staged);
        result
    }

    /// Removes `alias` when it points to `binary` or `previous`.
    pub(super) fn remove(binary: &Path, previous: &Path, alias: &Path) -> DaemonResult<()> {
        if points_to(alias, binary)? || points_to(alias, previous)? {
            fs::remove_file(alias)?;
        }
        Ok(())
    }

    fn points_to(alias: &Path, binary: &Path) -> DaemonResult<bool> {
        let target = match fs::read_link(alias) {
            Ok(target) => target,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::InvalidInput
                ) =>
            {
                return Ok(false);
            }
            Err(error) => return Err(error.into()),
        };
        let target = alias
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(target);
        Ok(target == binary
            || matches!((fs::canonicalize(target), fs::canonicalize(binary)), (Ok(a), Ok(b)) if a == b))
    }

    fn conflict(binary: &Path, alias: &Path) -> DaemonError {
        DaemonError::installation(format!(
            "{} already exists and is not a link to {}. Move or rename it before installing Stoa; it was not overwritten.",
            alias.display(),
            binary.display()
        ))
    }
}

#[cfg(test)]
mod windows_path_tests {
    use super::append_windows_path;

    #[test]
    fn appends_once_without_rewriting_existing_entries() {
        assert_eq!(
            append_windows_path(r"C:\Tools;C:\Windows", r"C:\Stoa\bin"),
            Some(r"C:\Tools;C:\Windows;C:\Stoa\bin".into())
        );
        assert_eq!(
            append_windows_path(r"C:\Tools;", r"C:\Stoa\bin"),
            Some(r"C:\Tools;C:\Stoa\bin".into())
        );
        assert_eq!(
            append_windows_path("", r"C:\Stoa\bin"),
            Some(r"C:\Stoa\bin".into())
        );
    }

    #[test]
    fn recognizes_case_slash_quotes_and_trailing_separator() {
        assert_eq!(
            append_windows_path(
                r#"C:\Tools;"c:/users/owner/appdata/local/stoa/bin/""#,
                r"C:\Users\Owner\AppData\Local\Stoa\bin",
            ),
            None
        );
    }
}

#[cfg(all(unix, test))]
mod tests {
    use super::unix_alias::*;
    use std::{fs, os::unix::fs::symlink, path::PathBuf};

    struct Fixture {
        root: PathBuf,
        binary: PathBuf,
        previous: PathBuf,
        alias: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("stoa-cli-path-{}", uuid::Uuid::now_v7()));
            let stoa = root.join("Application Support/Stoa");
            let binary = stoa.join("state/daemon-service/Stoa Daemon.app/Contents/MacOS/stoa");
            let previous = stoa.join("bin/stoa");
            let alias = root.join(".local/bin/stoa");
            fs::create_dir_all(binary.parent().unwrap()).unwrap();
            fs::create_dir_all(previous.parent().unwrap()).unwrap();
            fs::create_dir_all(alias.parent().unwrap()).unwrap();
            fs::write(&binary, b"first").unwrap();
            fs::write(&previous, b"standalone").unwrap();
            Self {
                root,
                binary,
                previous,
                alias,
            }
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn creates_idempotent_alias_and_tracks_atomic_upgrades() {
        let f = Fixture::new();
        install(&f.binary, &f.previous, &f.alias).unwrap();
        install(&f.binary, &f.previous, &f.alias).unwrap();
        assert_eq!(fs::read_link(&f.alias).unwrap(), f.binary);
        let replacement = f.root.join("replacement");
        fs::write(&replacement, b"upgraded").unwrap();
        fs::rename(replacement, &f.binary).unwrap();
        assert_eq!(fs::read(&f.alias).unwrap(), b"upgraded");
    }

    #[test]
    fn preserves_regular_file_and_directory_conflicts() {
        let f = Fixture::new();
        fs::write(&f.alias, b"user command").unwrap();
        assert!(check(&f.binary, &f.previous, &f.alias).is_err());
        assert!(install(&f.binary, &f.previous, &f.alias).is_err());
        retarget(&f.previous, &f.binary, &f.alias).unwrap();
        assert_eq!(fs::read(&f.alias).unwrap(), b"user command");
        fs::remove_file(&f.alias).unwrap();
        fs::create_dir(&f.alias).unwrap();
        assert!(install(&f.binary, &f.previous, &f.alias).is_err());
        assert!(f.alias.is_dir());
    }

    #[test]
    fn preserves_foreign_and_dangling_links() {
        let f = Fixture::new();
        let other = f.root.join("missing-command");
        symlink(&other, &f.alias).unwrap();
        assert!(install(&f.binary, &f.previous, &f.alias).is_err());
        assert_eq!(fs::read_link(&f.alias).unwrap(), other);
        fs::write(&other, b"foreign").unwrap();
        assert!(install(&f.binary, &f.previous, &f.alias).is_err());
        assert_eq!(fs::read(&f.alias).unwrap(), b"foreign");
    }

    #[test]
    fn retargets_a_relative_standalone_link_and_purging_removes_only_stoas() {
        let f = Fixture::new();
        symlink("../../Application Support/Stoa/bin/stoa", &f.alias).unwrap();
        check(&f.binary, &f.previous, &f.alias).unwrap();
        install(&f.binary, &f.previous, &f.alias).unwrap();
        assert_eq!(fs::read(&f.alias).unwrap(), b"first");
        // Purging removes the bundle and the binary, and the command that pointed at them.
        fs::remove_file(&f.binary).unwrap();
        remove(&f.binary, &f.previous, &f.alias).unwrap();
        assert!(fs::symlink_metadata(&f.alias).is_err());
        fs::write(&f.alias, b"user command").unwrap();
        remove(&f.binary, &f.previous, &f.alias).unwrap();
        assert_eq!(fs::read(&f.alias).unwrap(), b"user command");
    }

    #[test]
    fn retarget_repoints_only_an_existing_stoa_link() {
        let f = Fixture::new();
        retarget(&f.previous, &f.binary, &f.alias).unwrap();
        assert!(!f.alias.exists());
        symlink(&f.previous, &f.alias).unwrap();
        retarget(&f.previous, &f.binary, &f.alias).unwrap();
        retarget(&f.previous, &f.binary, &f.alias).unwrap();
        assert_eq!(fs::read_link(&f.alias).unwrap(), f.binary);
    }
}
