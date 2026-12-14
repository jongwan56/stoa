//! Mutations of files and folders explicitly named by a file Pane.
use super::directory_search::blocking;
use super::workspace_files::{ScopedPath, absent, resolve};
use super::*;
use serde::Deserialize;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt as _;
use std::{fs, io};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    cwd: String,
    request_id: String,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
enum Action {
    #[serde(rename = "fs.entry.create.request")]
    Create {
        parent_path: String,
        name: String,
        kind: EntryKind,
    },
    #[serde(rename = "fs.entry.rename.request")]
    Rename { path: String, name: String },
    #[serde(rename = "fs.entry.duplicate.request")]
    Duplicate { path: String },
    #[serde(rename = "fs.entry.delete.request")]
    Delete { path: String },
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum EntryKind {
    File,
    Directory,
}

struct Failure {
    message: String,
    text: Option<Value>,
}

impl From<DaemonError> for Failure {
    fn from(error: DaemonError) -> Self {
        if error.io().is_some_and(absent) {
            localized("File or folder no longer exists", "files.gone")
        } else {
            Self {
                message: error.user_message(),
                text: None,
            }
        }
    }
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        DaemonError::from(error).into()
    }
}

type Mutation = Result<String, Failure>;

fn localized(message: impl Into<String>, kind: &str) -> Failure {
    Failure {
        message: message.into(),
        text: Some(json!({"kind":kind})),
    }
}

fn exists(name: &str) -> Failure {
    Failure {
        message: format!("\x22{name}\x22 already exists"),
        text: Some(json!({"kind":"files.alreadyExists","params":{"name":name}})),
    }
}

pub(super) async fn handle(request: &Value) -> DaemonResult<Value> {
    let request: Request = serde_json::from_value(request.clone()).map_err(|error| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.files.entryRequestInvalid",
            error = error
        ))
    })?;
    let mut payload =
        json!({"cwd":request.cwd,"requestId":request.request_id,"success":false,"error":null});
    let (response, result_key, outcome) = match request.action {
        Action::Create {
            parent_path,
            name,
            kind,
        } => {
            payload["parentPath"] = json!(parent_path);
            (
                "fs.entry.create.response",
                Some("path"),
                create(&request.cwd, &parent_path, &name, kind).await,
            )
        }
        Action::Rename { path, name } => {
            payload["path"] = json!(path);
            (
                "fs.entry.rename.response",
                Some("renamedPath"),
                rename(&request.cwd, &path, &name).await,
            )
        }
        Action::Duplicate { path } => {
            payload["path"] = json!(path);
            (
                "fs.entry.duplicate.response",
                Some("duplicatedPath"),
                duplicate(&request.cwd, &path).await,
            )
        }
        Action::Delete { path } => {
            payload["path"] = json!(path);
            (
                "fs.entry.delete.response",
                None,
                delete(&request.cwd, &path).await,
            )
        }
    };
    if let Some(key) = result_key {
        payload[key] = Value::Null;
    }
    match outcome {
        Ok(path) => {
            payload["success"] = json!(true);
            if let Some(key) = result_key {
                payload[key] = json!(path);
            }
        }
        Err(error) => {
            payload["error"] = json!(error.message);
            if let Some(text) = error.text {
                payload["errorText"] = text;
            }
        }
    }
    Ok(json!({"messages":[{"type":response,"payload":payload}]}))
}

fn name_entry(name: &str) -> Result<&str, Failure> {
    let name = name.trim();
    if matches!(name, "" | "." | "..") {
        Err(localized("Invalid name", "files.invalidName"))
    } else if name.contains(['/', '\\']) || (cfg!(windows) && name.contains(':')) {
        Err(localized(
            "Name cannot contain path separators",
            "files.nameHasSeparator",
        ))
    } else {
        Ok(name)
    }
}

async fn create(cwd: &str, path: &str, name: &str, kind: EntryKind) -> Mutation {
    let name = name_entry(name)?.to_owned();
    let parent = resolve(cwd.trim(), path).await?;
    blocking(move || {
        if !fs::metadata(&parent.physical)?.is_dir() {
            return Err(localized(
                "Parent path is not a directory",
                "files.parentNotDirectory",
            ));
        }
        let target = parent.physical.join(&name);
        let opened = match kind {
            EntryKind::Directory => fs::create_dir(target),
            EntryKind::File => new_file(&target, 0o644).map(drop),
        };
        if let Err(error) = opened {
            return Err(if error.kind() == io::ErrorKind::AlreadyExists {
                exists(&name)
            } else {
                error.into()
            });
        }
        Ok(relative_child(Path::new(&parent.relative), &name))
    })
    .await?
}

/// For link mutations, resolve the parent and keep the name of the link itself.
async fn entry_path(scoped: &ScopedPath) -> DaemonResult<PathBuf> {
    let relative = Path::new(&scoped.relative);
    let parent = relative.parent().unwrap_or_else(|| Path::new("."));
    let name = relative.file_name().ok_or_else(|| {
        DaemonError::said(stoa_protocol::agent_text!("daemonAgents.files.nameUnknown"))
    })?;
    let location = resolve(&scoped.cwd.to_string_lossy(), &parent.to_string_lossy()).await?;
    Ok(location.physical.join(name))
}

fn relative_child(parent: &Path, name: &str) -> String {
    let parent = if parent == Path::new(".") {
        Path::new("")
    } else {
        parent
    };
    parent.join(name).to_string_lossy().into_owned()
}

async fn rename(cwd: &str, path: &str, name: &str) -> Mutation {
    let name = name_entry(name)?.to_owned();
    let scope = resolve(cwd.trim(), path).await?;
    if scope.physical == scope.root {
        return Err(localized(
            "Cannot rename the workspace root",
            "files.cannotRenameRoot",
        ));
    }
    let current = entry_path(&scope).await?;
    let directory = current.parent().expect("workspace file has a parent");
    let destination = directory.join(&name);
    let relative = relative_child(
        Path::new(&scope.relative)
            .parent()
            .unwrap_or_else(|| Path::new("")),
        &name,
    );
    if scope.relative == relative {
        return Ok(relative);
    }
    let case_only = match fs::symlink_metadata(&destination) {
        Ok(_)
            if same_entry(&current, &destination)?
                && current.to_string_lossy().to_lowercase()
                    == destination.to_string_lossy().to_lowercase() =>
        {
            true
        }
        Ok(_) => return Err(exists(&name)),
        Err(error) if absent(&error) => false,
        Err(error) => return Err(error.into()),
    };
    let tracked = crate::git::run_git(
        &scope.root,
        &[
            "--literal-pathspecs",
            "ls-files",
            "-z",
            "--",
            &scope.relative,
        ],
        Duration::from_secs(10),
    )
    .await
    .is_ok_and(|tracked| !tracked.is_empty());
    if tracked {
        crate::git::run_git(
            &scope.root,
            &["mv", "--", &scope.relative, &relative],
            Duration::from_secs(15),
        )
        .await?;
    } else {
        let moved = blocking(move || {
            if case_only {
                fs::rename(current, destination)
            } else {
                rename_without_replacement(&current, &destination)
            }
        })
        .await?;
        if let Err(error) = moved {
            return Err(if error.kind() == io::ErrorKind::AlreadyExists {
                exists(&name)
            } else {
                error.into()
            });
        }
    }
    Ok(relative)
}

async fn duplicate(cwd: &str, path: &str) -> Mutation {
    let scope = resolve(cwd.trim(), path).await?;
    if scope.physical == scope.root {
        return Err(localized(
            "Cannot duplicate the workspace root",
            "files.cannotDuplicateRoot",
        ));
    }
    let current = entry_path(&scope).await?;
    blocking(move || {
        use std::ffi::OsStr;
        let directory = current.parent().expect("workspace file has a parent");
        let file = current.file_name().expect("workspace file has a name");
        let is_directory = fs::symlink_metadata(&current)?.is_dir();
        let path = Path::new(file);
        let name = if is_directory {
            file
        } else {
            path.file_stem().unwrap_or(file)
        }
        .to_string_lossy();
        let extension = if is_directory {
            None
        } else {
            path.extension().and_then(OsStr::to_str)
        };
        let staged = StagedCopy(directory.join(format!(".stoa-copy-{}", Uuid::new_v4())));
        copy_entry(&current, &staged.0)?;
        for index in 1_u64.. {
            let suffix = if index == 1 {
                String::from(" copy")
            } else {
                format!(" copy {index}")
            };
            let duplicate = extension.map_or_else(
                || format!("{name}{suffix}"),
                |ext| format!("{name}{suffix}.{ext}"),
            );
            match rename_without_replacement(&staged.0, &directory.join(&duplicate)) {
                Ok(()) => {
                    return Ok(relative_child(
                        Path::new(&scope.relative)
                            .parent()
                            .unwrap_or_else(|| Path::new("")),
                        &duplicate,
                    ));
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error.into()),
            }
        }
        unreachable!()
    })
    .await?
}

async fn delete(cwd: &str, path: &str) -> Mutation {
    let scope = resolve(cwd.trim(), path).await?;
    if scope.physical == scope.root {
        return Err(localized(
            "Cannot delete the workspace root",
            "files.cannotDeleteRoot",
        ));
    }
    let current = entry_path(&scope).await?;
    blocking(move || {
        remove_entry(&current)?;
        Ok(scope.relative)
    })
    .await?
}

struct StagedCopy(PathBuf);

impl Drop for StagedCopy {
    fn drop(&mut self) {
        let _ = remove_entry(&self.0);
    }
}

fn copy_entry(source: &Path, target: &Path) -> io::Result<()> {
    let options = fs::symlink_metadata(source)?;
    let kind = options.file_type();
    if kind.is_symlink() {
        return copy_link(source, target, &kind);
    }
    if kind.is_dir() {
        fs::create_dir(target)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            copy_entry(&entry.path(), &target.join(entry.file_name()))?;
        }
    } else if kind.is_file() {
        let mut original = open_source(source)?;
        if !original.metadata()?.is_file() {
            return Err(io::Error::other("Source changed during copy"));
        }
        let mut copy = new_file(target, 0o600)?;
        io::copy(&mut original, &mut copy)?;
    } else {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "File type cannot be duplicated",
        ));
    }
    let mut times = fs::FileTimes::new();
    if let Ok(modified) = options.modified() {
        times = times.set_modified(modified);
    }
    if let Ok(accessed) = options.accessed() {
        times = times.set_accessed(accessed);
    }
    let finished = open_attributes(target)?;
    finished.set_times(times)?;
    fs::set_permissions(target, options.permissions())?;
    Ok(())
}

fn new_file(path: &Path, mode: u32) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(mode);
    #[cfg(windows)]
    let _ = mode;
    options.open(path)
}

fn open_source(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

fn remove_entry(path: &Path) -> io::Result<()> {
    let kind = fs::symlink_metadata(path)?.file_type();
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if kind.is_symlink_dir() {
            return fs::remove_dir(path);
        }
    }
    if kind.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

#[cfg(unix)]
fn copy_link(source: &Path, target: &Path, _: &fs::FileType) -> io::Result<()> {
    std::os::unix::fs::symlink(fs::read_link(source)?, target)
}

#[cfg(windows)]
fn copy_link(source: &Path, target: &Path, kind: &fs::FileType) -> io::Result<()> {
    use std::os::windows::fs::{FileTypeExt, symlink_dir, symlink_file};
    let name = fs::read_link(source)?;
    if kind.is_symlink_dir() {
        symlink_dir(name, target)
    } else {
        symlink_file(name, target)
    }
}

#[cfg(unix)]
fn open_attributes(path: &Path) -> io::Result<fs::File> {
    fs::File::open(path)
}

#[cfg(windows)]
fn open_attributes(path: &Path) -> io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_WRITE_ATTRIBUTES,
    };
    fs::OpenOptions::new()
        .access_mode(FILE_WRITE_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(unix)]
fn same_entry(a: &Path, b: &Path) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    let a = fs::symlink_metadata(a)?;
    let b = fs::symlink_metadata(b)?;
    Ok((a.dev(), a.ino()) == (b.dev(), b.ino()))
}

#[cfg(windows)]
fn same_entry(a: &Path, b: &Path) -> io::Result<bool> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_READ_ATTRIBUTES, GetFileInformationByHandle,
    };
    let id = |path: &Path| {
        let file = fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle().cast(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok((
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
        ))
    };
    Ok(id(a)? == id(b)?)
}

#[cfg(unix)]
fn rename_without_replacement(source: &Path, target: &Path) -> io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let source = CString::new(source.as_os_str().as_bytes())?;
    let target = CString::new(target.as_os_str().as_bytes())?;
    // Both paths are NUL-terminated and kept alive across the syscall.
    #[cfg(target_os = "macos")]
    let result = unsafe { libc::renamex_np(source.as_ptr(), target.as_ptr(), libc::RENAME_EXCL) };
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            source.as_ptr(),
            libc::AT_FDCWD,
            target.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn rename_without_replacement(source: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileW;
    let wide = |path: &Path| {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>()
    };
    let from = wide(source);
    let to = wide(target);
    if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[tokio::test]
    async fn file_menus_keep_git_renames_copy_names_and_symlink_targets() {
        let root = std::env::temp_dir().join(format!("stoa-mutations-{}", Uuid::now_v7()));
        fs::create_dir_all(&root).unwrap();
        let cwd = root.to_string_lossy();
        for args in [&["init", "-q"][..], &["add", "--", "track.txt"][..]] {
            if args[0] == "add" {
                fs::write(root.join("track.txt"), "tracked").unwrap();
            }
            crate::git::run_git(&root, args, Duration::from_secs(5))
                .await
                .unwrap();
        }
        let renamed = handle(&json!({
            "type":"fs.entry.rename.request","cwd":cwd,"path":"track.txt",
            "name":"renamed.txt","requestId":"rename"
        }))
        .await
        .unwrap();
        assert_eq!(
            renamed["messages"][0]["payload"]["renamedPath"],
            "renamed.txt"
        );
        assert_eq!(
            crate::git::run_git(&root, &["ls-files"], Duration::from_secs(5))
                .await
                .unwrap()
                .trim(),
            "renamed.txt"
        );
        let copy = handle(&json!({
            "type":"fs.entry.duplicate.request","cwd":cwd,"path":"renamed.txt","requestId":"copy"
        }))
        .await
        .unwrap();
        assert_eq!(
            copy["messages"][0]["payload"]["duplicatedPath"],
            "renamed copy.txt"
        );
        assert_eq!(
            fs::read_to_string(root.join("renamed copy.txt")).unwrap(),
            "tracked"
        );
        symlink("renamed.txt", root.join("link")).unwrap();
        let deleted = handle(&json!({
            "type":"fs.entry.delete.request","cwd":cwd,"path":"link","requestId":"delete"
        }))
        .await
        .unwrap();
        assert_eq!(deleted["messages"][0]["payload"]["success"], true);
        assert!(!root.join("link").exists());
        assert!(root.join("renamed.txt").exists());
        let root_delete = handle(&json!({
            "type":"fs.entry.delete.request","cwd":cwd,"path":".","requestId":"no"
        }))
        .await
        .unwrap();
        assert_eq!(
            root_delete["messages"][0]["payload"]["errorText"]["kind"],
            "files.cannotDeleteRoot"
        );
        fs::remove_dir_all(root).unwrap();
    }
}
