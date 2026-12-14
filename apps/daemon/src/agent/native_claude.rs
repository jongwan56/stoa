//! The native records the Pane's Claude Code session list reads.
use super::*;
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
#[cfg(target_os = "macos")]
use unicode_normalization::UnicodeNormalization;

const SESSION_WINDOW: usize = 500;
const TIMEOUT: Duration = Duration::from_secs(45);
static LISTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

pub(super) async fn list(cwd: &Path, include_all: bool, listing: Listing) -> DaemonResult<Value> {
    let login = crate::login_path::current().await;
    list_with_environment(cwd, include_all, &login.env, listing).await
}

/// Claude Code's stored sessions in `cwd` or every directory, newest first, as `/resume` lists
/// them or ([`Listing::Every`]) all of them.
pub(super) async fn list_with_environment(
    cwd: &Path,
    include_all: bool,
    environment: &ShellEnvironment,
    listing: Listing,
) -> DaemonResult<Value> {
    let config_dir = config_dir(environment);
    let config_dir = if config_dir.is_absolute() {
        config_dir
    } else {
        cwd.join(config_dir)
    };
    let cwd = (!include_all).then(|| cwd.to_path_buf());
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    let permit = tokio::time::timeout_at(deadline, LISTS.acquire())
        .await
        .map_err(|_| list_timeout())?
        .expect("session listing semaphore stays open");
    let task = stoa_text::spawn_blocking(move || {
        let _permit = permit;
        load_sessions(&config_dir, cwd.as_deref(), listing, deadline.into_std())
    });
    tokio::time::timeout_at(deadline, task)
        .await
        .map_err(|_| list_timeout())?
        .map_err(|error| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.sessions.claudeListFailed",
                error = error
            ))
        })?
        .map(|value| json!(value))
}

/// A variable of `env` as Claude Code reads it: by any letter case on Windows, where variable names
/// are case-insensitive.
pub(crate) fn variable<'a>(env: &'a ShellEnvironment, name: &str) -> Option<&'a str> {
    if cfg!(windows) {
        env.iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    } else {
        env.get(name).map(String::as_str)
    }
}

/// Claude Code's config directory: `CLAUDE_CONFIG_DIR` as it is (an empty one names the working
/// directory, as Claude Code takes it), else `.claude` in the home folder. An empty `HOME` counts as
/// unset, as it does for Claude Code's runtime.
pub(crate) fn config_dir(env: &ShellEnvironment) -> PathBuf {
    variable(env, "CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let home = variable(env, if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .filter(|home| !home.is_empty())
                .map(PathBuf::from)
                .or_else(|| directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()))
                .unwrap_or_else(|| PathBuf::from("."));
            home.join(".claude")
        })
}

pub(crate) async fn last_title(
    env: &ShellEnvironment,
    cwd: &Path,
    session: &str,
) -> Option<(bool, String)> {
    Uuid::parse_str(session).ok()?;
    let home = config_dir(env);
    let home = if home.is_absolute() {
        home
    } else {
        cwd.join(home)
    };
    let cwd = cwd.to_owned();
    let name = format!("{session}.jsonl");
    native_records::read(move |deadline| {
        use std::io::{Read, Seek, SeekFrom};
        const WINDOW: u64 = 64 * 1024;
        let path = find_transcript(&home, Some(&cwd), &name, deadline)?;
        let mut file = fs::File::open(path).ok()?;
        let size = file.metadata().ok()?.len();
        file.seek(SeekFrom::Start(size.saturating_sub(WINDOW)))
            .ok()?;
        let mut bytes = Vec::new();
        file.take(WINDOW).read_to_end(&mut bytes).ok()?;
        let mut custom = None;
        let mut generated = None;
        for line in bytes.split(|byte| *byte == b'\n') {
            if !(contains(line, b"\"custom-title\"") || contains(line, b"\"ai-title\"")) {
                continue;
            }
            let Ok(row) = serde_json::from_slice::<Value>(line) else {
                continue;
            };
            if row["isSidechain"] == true {
                continue;
            }
            if row["type"] == "custom-title" {
                if let Some(title) = nonempty(&row["customTitle"]) {
                    custom = Some(title.to_owned());
                }
            } else if row["type"] == "ai-title"
                && let Some(title) = nonempty(&row["aiTitle"])
            {
                generated = Some(title.to_owned());
            }
        }
        custom
            .map(|title| (true, title))
            .or_else(|| generated.map(|title| (false, title)))
    })
    .await
}

pub(crate) async fn read_image(
    env: &ShellEnvironment,
    cwd: Option<&str>,
    session: &str,
    message: &str,
    index: u64,
) -> Option<(String, Vec<u8>)> {
    Uuid::parse_str(session).ok()?;
    let home = config_dir(env);
    if !home.is_absolute() {
        return None;
    }
    let message = message.to_owned();
    let filename = format!("{session}.jsonl");
    let cwd = cwd.map(PathBuf::from);
    let index = usize::try_from(index).ok()?;
    super::native_records::read(move |stop| {
        let path = find_transcript(&home, cwd.as_deref(), &filename, stop)?;
        super::native_records::scan(&path, stop, |line| {
            if !line.contains(&message) || !line.contains("\"image\"") {
                return None;
            }
            let record: Value = serde_json::from_str(line).ok()?;
            let attachment = &record["attachment"];
            let blocks = if record["type"] == "user" && record["uuid"] == message {
                record["message"]["content"].as_array()?
            } else if record["type"] == "attachment"
                && attachment["type"] == "queued_command"
                && attachment["source_uuid"] == message
            {
                attachment["prompt"].as_array()?
            } else {
                return None;
            };
            Some(
                blocks
                    .iter()
                    .filter_map(|block| {
                        let source = &block["source"];
                        if block["type"] != "image" || source["type"] != "base64" {
                            return None;
                        }
                        Some((
                            source["media_type"].as_str().unwrap_or("image/png"),
                            source["data"].as_str()?,
                        ))
                    })
                    .nth(index)
                    .and_then(|(mime, data)| Some((mime.to_owned(), BASE64.decode(data).ok()?))),
            )
        })
        .flatten()
    })
    .await
}

pub(crate) fn find_transcript(
    home: &Path,
    cwd: Option<&Path>,
    filename: &str,
    stop: Instant,
) -> Option<PathBuf> {
    find_transcript_result(home, cwd, filename, stop)
        .ok()
        .flatten()
}

/// An exact lookup for resuming a session. Absence is authoritative only if the search finished
/// and could read every place Claude may have stored the transcript.
pub(crate) fn find_transcript_result(
    home: &Path,
    cwd: Option<&Path>,
    filename: &str,
    stop: Instant,
) -> DaemonResult<Option<PathBuf>> {
    within(stop)?;
    let projects = home.join("projects");
    let mut access_error = None;
    if let Some(cwd) = cwd
        && let Some(path) = transcript_file(
            projects.join(project_name(cwd)).join(filename),
            &mut access_error,
        )
    {
        return Ok(Some(path));
    }
    let dirs = match fs::read_dir(projects) {
        Ok(dirs) => dirs,
        Err(error) if missing(&error) => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    for dir in dirs {
        within(stop)?;
        let dir = match dir.and_then(|dir| Ok(dir.file_type()?.is_dir().then(|| dir.path()))) {
            Ok(dir) => dir,
            Err(error) if missing(&error) => None,
            Err(error) => {
                access_error.get_or_insert(error);
                None
            }
        };
        if let Some(dir) = dir
            && let Some(path) = transcript_file(dir.join(filename), &mut access_error)
        {
            return Ok(Some(path));
        }
    }
    match access_error {
        Some(error) => Err(error.into()),
        None => Ok(None),
    }
}

fn transcript_file(path: PathBuf, access_error: &mut Option<io::Error>) -> Option<PathBuf> {
    match fs::symlink_metadata(&path) {
        Ok(entry) => entry.is_file().then_some(path),
        Err(error) if missing(&error) => None,
        Err(error) => {
            access_error.get_or_insert(error);
            None
        }
    }
}

fn list_timeout() -> DaemonError {
    DaemonError::said(stoa_protocol::agent_text!(
        "daemonAgents.sessions.claudeListTimeout"
    ))
}

fn project_name(cwd: &Path) -> String {
    let cwd = super::directory_search::canonical(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let path = cwd.to_string_lossy();
    #[cfg(target_os = "macos")]
    let path = path.nfc().collect::<String>();
    let mut slug = String::new();
    let mut hash = 0_i32;
    let mut truncated = false;
    for code in path.encode_utf16() {
        hash = hash.wrapping_mul(31).wrapping_add(i32::from(code));
        if slug.len() >= 200 {
            truncated = true;
            continue;
        }
        if let Some(character) = char::from_u32(u32::from(code)).filter(char::is_ascii_alphanumeric)
        {
            slug.push(character);
        } else {
            slug.push('-');
        }
    }
    if truncated {
        slug.push('-');
        let alphabet = b"0123456789abcdefghijklmnopqrstuvwxyz";
        let mut hash = hash.unsigned_abs();
        let mut suffix = Vec::new();
        loop {
            suffix.push(char::from(alphabet[(hash % 36) as usize]));
            hash /= 36;
            if hash == 0 {
                break;
            }
        }
        slug.extend(suffix.into_iter().rev());
    }
    slug
}

fn load_sessions(
    config_dir: &Path,
    cwd: Option<&Path>,
    listing: Listing,
    deadline: Instant,
) -> DaemonResult<Vec<Value>> {
    let projects = config_dir.join("projects");
    let mut access_error = None;
    let mut candidates = Vec::new();
    if let Some(cwd) = cwd {
        let folder = projects.join(project_name(cwd));
        match fs::read_dir(&folder) {
            Ok(entries) => collect(
                entries,
                &folder,
                Some(cwd),
                deadline,
                &mut candidates,
                &mut access_error,
            )?,
            Err(error) if missing(&error) => return Ok(Vec::new()),
            Err(error) => {
                return Err(DaemonError::from(error).during(stoa_text::text!(
                    "daemonAgents.claude.sessionFolderUnreadable"
                )));
            }
        }
    } else {
        let entries = match fs::read_dir(&projects) {
            Ok(entries) => entries,
            Err(error) if missing(&error) => return Ok(Vec::new()),
            Err(error) => {
                return Err(DaemonError::from(error).during(stoa_text::text!(
                    "daemonAgents.claude.sessionFolderUnreadable"
                )));
            }
        };
        for entry in entries {
            within(deadline)?;
            let entry = entry?;
            // Claude Code skips a linked project folder when it lists every project.
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => {}
                Ok(_) => continue,
                Err(error) if missing(&error) => continue,
                Err(error) => return Err(error.into()),
            }
            let folder = entry.path();
            match fs::read_dir(&folder) {
                Ok(entries) => collect(
                    entries,
                    &folder,
                    None,
                    deadline,
                    &mut candidates,
                    &mut access_error,
                )?,
                Err(error) if missing(&error) => {}
                Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                    access_error.get_or_insert(error);
                }
                Err(error) => return Err(error.into()),
            }
        }
    }
    if candidates.is_empty()
        && let Some(error) = access_error
    {
        return Err(DaemonError::from(error).during(stoa_text::text!(
            "daemonAgents.claude.sessionRecordInaccessible"
        )));
    }
    candidates.sort_unstable_by_key(|candidate| std::cmp::Reverse(candidate.modified));
    let mut sessions: Vec<Session> = Vec::new();
    let mut parsed = false;
    let mut read_error = None;
    // Newest files first, until the list holds as many sessions as it shows: a session the list
    // leaves out does not count.
    for candidate in candidates {
        if sessions.len() >= SESSION_WINDOW {
            break;
        }
        within(deadline)?;
        match read_session(&candidate, listing, deadline) {
            Ok(session) => {
                parsed = true;
                let Some(session) = session else { continue };
                // The same session in two project folders is listed once, by its newer copy.
                match sessions.iter_mut().find(|listed| listed.id == session.id) {
                    Some(listed) if listed.modified < session.modified => *listed = session,
                    Some(_) => {}
                    None => sessions.push(session),
                }
            }
            Err(DaemonError::Io(error))
                if missing(&error) || error.kind() == io::ErrorKind::PermissionDenied =>
            {
                read_error.get_or_insert(error);
            }
            Err(error) => return Err(error),
        }
    }
    if !parsed && let Some(error) = read_error {
        return Err(DaemonError::from(error).during(stoa_text::text!(
            "daemonAgents.claude.sessionRecordUnreadable"
        )));
    }
    // Claude Code puts the newer file first among sessions shown at the same time.
    sessions.sort_by(|left, right| {
        (right.updated, right.modified, &right.id).cmp(&(left.updated, left.modified, &left.id))
    });
    Ok(sessions.into_iter().map(Session::into_value).collect())
}

/// Which sessions a list holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Listing {
    /// The ones Claude Code's own `/resume` list and `--continue` offer: not those a program ran
    /// (`claude -p`, the Agent SDK), not a subagent's, and not one continued in another session.
    Resume,
    /// Every stored session, for finding one by its ID, which Claude Code resumes whatever it is.
    Every,
}

struct Candidate {
    path: PathBuf,
    id: String,
    folder: PathBuf,
    /// The directory the listed project folder stands for, when the list is for one directory.
    project: Option<PathBuf>,
    modified: SystemTime,
    size: u64,
}

/// The transcripts in a project folder: regular files named `<session UUID>.jsonl`, as Claude
/// Code names them. A linked transcript is left out, as Claude Code leaves it out.
fn collect(
    entries: fs::ReadDir,
    folder: &Path,
    project: Option<&Path>,
    deadline: Instant,
    candidates: &mut Vec<Candidate>,
    access_error: &mut Option<io::Error>,
) -> DaemonResult<()> {
    for entry in entries {
        within(deadline)?;
        let path = entry?.path();
        let Some(id) = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_suffix(".jsonl"))
            .filter(|id| is_session_id(id))
        else {
            continue;
        };
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_file() => candidates.push(Candidate {
                id: id.to_owned(),
                folder: folder.to_path_buf(),
                project: project.map(Path::to_path_buf),
                modified: metadata.modified().unwrap_or(UNIX_EPOCH),
                size: metadata.len(),
                path,
            }),
            Ok(_) => {}
            Err(error) if missing(&error) => {}
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                access_error.get_or_insert(error);
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// A UUID in its 8-4-4-4-12 hexadecimal form, in either case.
fn is_session_id(text: &str) -> bool {
    let groups = text.split('-').map(str::len).collect::<Vec<_>>();
    groups == [8, 4, 4, 4, 12]
        && text
            .bytes()
            .all(|byte| byte == b'-' || byte.is_ascii_hexdigit())
}

fn missing(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    )
}

fn within(deadline: Instant) -> DaemonResult<()> {
    if Instant::now() >= deadline {
        return Err(list_timeout());
    }
    Ok(())
}

/// How much of a transcript's start and end Claude Code's session list reads.
const WINDOW: u64 = 64 * 1024;

/// A session as the list shows it.
struct Session {
    id: String,
    cwd: PathBuf,
    title: Option<String>,
    preview: String,
    branch: Option<String>,
    modified: SystemTime,
    /// Milliseconds since the epoch.
    updated: i64,
}

impl Session {
    fn into_value(self) -> Value {
        json!({
            "threadId": self.id, "cwd": self.cwd, "updatedAt": self.updated,
            "title": self.title, "preview": self.preview, "gitBranch": self.branch,
        })
    }
}

/// Reads a transcript as Claude Code's `/resume` list does: only its first and last 64 KiB.
fn read_session(
    candidate: &Candidate,
    listing: Listing,
    deadline: Instant,
) -> DaemonResult<Option<Session>> {
    let (head, tail) = windows(&candidate.path, candidate.size)?;
    if listing == Listing::Resume && hidden(candidate, &head, &tail, deadline)? {
        return Ok(None);
    }
    let Some(cwd) = last_typed(&tail, "relocatedCwd", "relocated")
        .filter(|cwd| !cwd.is_empty())
        .or_else(|| first_string(&head, "cwd"))
        .map(PathBuf::from)
        .or_else(|| candidate.project.clone())
    else {
        return Ok(None);
    };
    let (first_prompt, command) = first_prompt(&head, candidate.size > WINDOW);
    let prompt = first_prompt.clone().or(command);
    let custom = last_typed(&tail, "customTitle", "custom-title");
    let title = match &custom {
        Some(title) => Some(title.clone()),
        None => side_title(&candidate.folder.join(&candidate.id)),
    }
    .filter(|title| !title.is_empty())
    .or_else(|| last_typed(&head, "customTitle", "custom-title"))
    .filter(|title| !title.is_empty())
    .or_else(|| last_typed(&tail, "aiTitle", "ai-title").filter(|title| !title.is_empty()))
    .or_else(|| last_typed(&head, "aiTitle", "ai-title").filter(|title| !title.is_empty()))
    .or_else(|| last_field(&tail, "summary").filter(|summary| !summary.is_empty()))
    .or_else(|| last_field(&tail, "lastPrompt").filter(|prompt| !prompt.is_empty()))
    .or_else(|| prompt.clone());
    let preview = prompt
        .as_deref()
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(160)
        .collect();
    let modified = millis(candidate.modified);
    let updated = last_message_time(&tail).map_or(modified, |time| time.min(modified));
    Ok(Some(Session {
        id: candidate.id.clone(),
        cwd,
        title,
        preview,
        branch: last_string(&tail, "gitBranch").or_else(|| first_string(&head, "gitBranch")),
        modified: candidate.modified,
        updated,
    }))
}

fn millis(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|time| i64::try_from(time.as_millis()).ok())
        .unwrap_or_default()
}

/// The first and last 64 KiB of a file, the same text when it is no longer than that.
fn windows(path: &Path, size: u64) -> io::Result<(String, String)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = fs::File::open(path)?;
    let mut head = Vec::new();
    (&mut file).take(WINDOW).read_to_end(&mut head)?;
    let head = String::from_utf8_lossy(&head).into_owned();
    if size <= WINDOW {
        return Ok((head.clone(), head));
    }
    file.seek(SeekFrom::Start(size - WINDOW))?;
    let mut tail = Vec::new();
    file.take(WINDOW).read_to_end(&mut tail)?;
    Ok((head, String::from_utf8_lossy(&tail).into_owned()))
}

/// Whether Claude Code's `/resume` leaves the session out.
fn hidden(candidate: &Candidate, head: &str, tail: &str, deadline: Instant) -> DaemonResult<bool> {
    let entrypoint = first_string(head, "entrypoint").or_else(|| last_string(tail, "entrypoint"));
    if entrypoint
        .is_some_and(|entrypoint| matches!(entrypoint.as_str(), "sdk-cli" | "sdk-ts" | "sdk-py"))
    {
        return Ok(true);
    }
    let kind_line = head.lines().find(|line| line.contains("\"parentUuid\":"));
    let kind = kind_line
        .and_then(|line| serde_json::from_str::<Value>(line).ok())
        .and_then(|row| row["sessionKind"].as_str().map(str::to_owned))
        .or_else(|| first_string(head, "sessionKind"));
    if kind.is_some_and(|kind| matches!(kind.as_str(), "daemon" | "daemon-worker")) {
        return Ok(true);
    }
    let first_line = head.split('\n').next().unwrap_or_default();
    if first_line.contains("\"isSidechain\":true") || first_line.contains("\"isSidechain\": true") {
        return Ok(true);
    }
    // A conversation of only local commands or attachments, without a message.
    let message = |text: &str| {
        ["user", "assistant"].iter().any(|kind| {
            text.contains(&format!("\"type\":\"{kind}\""))
                || text.contains(&format!("\"type\": \"{kind}\""))
        })
    };
    if head.contains("\"parentUuid\":") && !message(head) && !message(tail) {
        return Ok(true);
    }
    match continued_in(tail) {
        Some(target) => has_messages(&candidate.folder.join(format!("{target}.jsonl")), deadline),
        None => Ok(false),
    }
}

/// The session this one was continued in, when its end says so and no turn finished after.
fn continued_in(tail: &str) -> Option<String> {
    if !tail.contains("\"type\":\"continued-in\"") {
        return None;
    }
    for line in tail.lines().rev() {
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if row["type"] == "continued-in" {
            if let Some(target) = row["continuedInSessionId"]
                .as_str()
                .filter(|id| is_session_id(id))
            {
                return Some(target.to_owned());
            }
            continue;
        }
        let finished_reply = row["type"] == "assistant"
            && row["message"]["stop_reason"].is_string()
            && row["isApiErrorMessage"] != true;
        let prompt = crate::agent_runtime::claude_fork::shown_prompt(&row, &mut |_| {}).is_some();
        if finished_reply || prompt {
            return None;
        }
    }
    None
}

/// Whether a transcript holds a message, looking through at most 16 MiB of it.
fn has_messages(path: &Path, deadline: Instant) -> DaemonResult<bool> {
    use std::io::Read;
    const LIMIT: usize = 16 * 1024 * 1024;
    let needle = b"\"parentUuid\":";
    let file = match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => fs::File::open(path),
        Ok(_) => return Ok(false),
        Err(error) if missing(&error) => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    let mut file = match file {
        Ok(file) => file,
        Err(error) if missing(&error) => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    let mut seen = 0;
    let mut carry = Vec::new();
    let mut chunk = vec![0; 1024 * 1024];
    loop {
        within(deadline)?;
        let read = file.read(&mut chunk)?;
        if read == 0 {
            return Ok(false);
        }
        carry.extend_from_slice(&chunk[..read]);
        if carry.windows(needle.len()).any(|bytes| bytes == needle) {
            return Ok(true);
        }
        seen += read;
        if seen >= LIMIT {
            return Ok(true);
        }
        let keep = carry.len().saturating_sub(needle.len());
        carry.drain(..keep);
    }
}

/// The first prompt in the head, as the list shows it, and the first command run when there is
/// none. A line cut by the end of the head (a prompt longer than it) is read as far as it goes.
fn first_prompt(head: &str, cut: bool) -> (Option<String>, Option<String>) {
    let mut command = None;
    let lines = head.split('\n').collect::<Vec<_>>();
    for (index, line) in lines.iter().enumerate() {
        if !(line.contains("\"type\":\"user\"") || line.contains("\"type\": \"user\"")) {
            continue;
        }
        let row = match serde_json::from_str::<Value>(line) {
            Ok(row) => row,
            Err(_) if cut && index == lines.len() - 1 => {
                return (cut_prompt(line), command);
            }
            Err(_) => continue,
        };
        let prompt = crate::agent_runtime::claude_fork::shown_prompt(&row, &mut |name| {
            command.get_or_insert_with(|| name.to_owned());
        });
        if prompt.is_some() {
            return (prompt, command);
        }
    }
    (None, command)
}

/// The text of a user line cut short: its content string as far as the cut.
fn cut_prompt(line: &str) -> Option<String> {
    let start = line.find("\"content\":\"")? + "\"content\":\"".len();
    let mut text = String::new();
    let mut characters = line[start..].chars();
    while let Some(character) = characters.next() {
        match character {
            '"' => break,
            '\\' => match characters.next() {
                Some('n') => text.push('\n'),
                Some('t') => text.push('\t'),
                Some('u') => {
                    let code = characters.by_ref().take(4).collect::<String>();
                    if let Some(decoded) =
                        u32::from_str_radix(&code, 16).ok().and_then(char::from_u32)
                    {
                        text.push(decoded);
                    }
                }
                Some(other) => text.push(other),
                None => break,
            },
            other => text.push(other),
        }
    }
    let text = text.replace('\n', " ");
    let text = text.trim();
    (!text.is_empty()).then(|| {
        let cut = text.chars().take(200).collect::<String>();
        if cut.len() < text.len() {
            format!("{}…", cut.trim())
        } else {
            cut
        }
    })
}

/// The string after the first `"key":"` (or `"key": "`) in `text`.
fn first_string(text: &str, key: &str) -> Option<String> {
    let compact = format!("\"{key}\":\"");
    let spaced = format!("\"{key}\": \"");
    let (at, prefix) = match text.find(&compact) {
        Some(at) => (at, compact.len()),
        None => (text.find(&spaced)?, spaced.len()),
    };
    json_string(&text[at + prefix - 1..])
}

/// The string after the last `"key":"` (or `"key": "`) in `text` that ends within it.
fn last_string(text: &str, key: &str) -> Option<String> {
    let mut found = Vec::new();
    for pattern in [format!("\"{key}\":\""), format!("\"{key}\": \"")] {
        found.extend(
            text.match_indices(&pattern)
                .map(|(at, _)| at + pattern.len() - 1),
        );
    }
    found.sort_unstable();
    found
        .into_iter()
        .rev()
        .find_map(|at| json_string(&text[at..]))
}

/// The JSON string that starts at the opening quote of `text`, if it ends there.
fn json_string(text: &str) -> Option<String> {
    let mut escaped = false;
    for (index, byte) in text.bytes().enumerate().skip(1) {
        match byte {
            _ if escaped => escaped = false,
            b'\\' => escaped = true,
            b'"' => return serde_json::from_str(&text[..=index]).ok(),
            _ => {}
        }
    }
    None
}

/// The `field` of the last line of `text` that is a `kind` record. A record line the window cut
/// at its start is read from where the record begins.
fn last_typed(text: &str, field: &str, kind: &str) -> Option<String> {
    let compact = format!("\"type\":\"{kind}\"");
    let spaced = format!("\"type\": \"{kind}\"");
    let named = format!("\"{field}\":");
    for line in text.lines().rev() {
        if !line.contains(&named) || !(line.contains(&compact) || line.contains(&spaced)) {
            continue;
        }
        let row = serde_json::from_str::<Value>(line).ok().or_else(|| {
            let start = line.rfind(&format!("{{{compact}"))?;
            (start > 0 && !matches!(line.as_bytes()[start - 1], b':' | b',' | b'['))
                .then(|| serde_json::from_str::<Value>(&line[start..]).ok())
                .flatten()
        });
        if let Some(value) = row
            .filter(|row| row["type"] == kind)
            .and_then(|row| row[field].as_str().map(str::to_owned))
        {
            return Some(value);
        }
    }
    None
}

/// The `field` of the last line of `text` that holds it as a string, whatever the record.
fn last_field(text: &str, field: &str) -> Option<String> {
    let named = format!("\"{field}\":");
    text.lines()
        .rev()
        .filter(|line| line.contains(&named))
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find_map(|row| row[field].as_str().map(str::to_owned))
}

/// The time of the last message in the tail, in milliseconds since the epoch.
fn last_message_time(tail: &str) -> Option<i64> {
    tail.lines()
        .rev()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|row| matches!(row["type"].as_str(), Some("user" | "assistant")))
        .find_map(|row| {
            row["timestamp"]
                .as_str()?
                .parse::<jiff::Timestamp>()
                .ok()
                .map(|time| time.as_millisecond())
        })
}

/// The title kept beside a transcript (`<session>/custom-title.json`), cleaned as Claude Code
/// cleans it.
fn side_title(session_folder: &Path) -> Option<String> {
    let text = fs::read_to_string(session_folder.join("custom-title.json")).ok()?;
    let title = serde_json::from_str::<Value>(&text).ok()?["customTitle"]
        .as_str()?
        .to_owned();
    let mut cleaned = String::new();
    let mut gap = false;
    for character in title.trim().chars() {
        let format = matches!(character, '\u{2028}' | '\u{2029}')
            || character.is_control()
            || matches!(character, '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}');
        if format {
            gap = true;
            continue;
        }
        if gap {
            cleaned.push(' ');
            gap = false;
        }
        cleaned.push(character);
    }
    let title = cleaned
        .chars()
        .take(200)
        .collect::<String>()
        .trim()
        .to_owned();
    (!title.is_empty()).then_some(title)
}

fn contains(record: &[u8], needle: &[u8]) -> bool {
    record.windows(needle.len()).any(|bytes| bytes == needle)
}

fn nonempty(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[cfg(unix)]
    #[test]
    fn an_empty_home_counts_as_unset_and_an_empty_config_dir_as_the_working_directory() {
        let home = directories::BaseDirs::new()
            .unwrap()
            .home_dir()
            .join(".claude");
        assert_eq!(
            config_dir(&ShellEnvironment::from([("HOME".into(), String::new())])),
            home
        );
        assert_eq!(
            config_dir(&ShellEnvironment::from([(
                "CLAUDE_CONFIG_DIR".into(),
                String::new()
            )])),
            PathBuf::new()
        );
    }

    fn write_transcript(config: &Path, cwd: &Path, id: &str, records: &[Value], modified: u64) {
        let directory = config.join("projects").join(project_name(cwd));
        fs::create_dir_all(&directory).unwrap();
        let mut file = fs::File::create(directory.join(format!("{id}.jsonl"))).unwrap();
        writeln!(file, "{{not valid JSON").unwrap();
        for row in records {
            writeln!(file, "{row}").unwrap();
        }
        file.set_modified(UNIX_EPOCH + Duration::from_secs(modified))
            .unwrap();
    }

    #[tokio::test]
    async fn a_steered_images_message_is_found_in_its_original_project() {
        let config = std::env::temp_dir().join(format!("stoa-claude-image-{}", Uuid::now_v7()));
        let original_cwd = config.join("old");
        let current_cwd = config.join("new");
        let session = Uuid::now_v7().to_string();
        write_transcript(
            &config,
            &original_cwd,
            &session,
            &[
                json!({"type":"attachment","attachment":{"type":"queued_command","source_uuid":"user-message","prompt":[
                    {"type":"text","text":"look"},
                    {"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"AQI="}},
                ]}}),
            ],
            100,
        );
        let env =
            ShellEnvironment::from([("CLAUDE_CONFIG_DIR".into(), config.to_str().unwrap().into())]);
        assert_eq!(
            read_image(&env, current_cwd.to_str(), &session, "user-message", 0).await,
            Some(("image/jpeg".into(), vec![1, 2])),
        );
        assert!(
            read_image(&env, None, &session, "user-message", 1)
                .await
                .is_none()
        );
        fs::remove_dir_all(config).unwrap();
    }

    /// Writes a transcript as Claude Code does (compact JSON lines) and returns its session ID.
    fn session(config: &Path, cwd: &Path, rows: &[Value], modified: u64) -> String {
        let id = Uuid::new_v4().to_string();
        let directory = config.join("projects").join(project_name(cwd));
        fs::create_dir_all(&directory).unwrap();
        let mut file = fs::File::create(directory.join(format!("{id}.jsonl"))).unwrap();
        for row in rows {
            let mut row = row.clone();
            if row["type"] == "user" || row["type"] == "assistant" {
                row["sessionId"] = json!(id);
                row["cwd"]
                    .as_str()
                    .is_none()
                    .then(|| row["cwd"] = json!(cwd));
                row["timestamp"]
                    .as_str()
                    .is_none()
                    .then(|| row["timestamp"] = json!("2026-12-01T00:00:00.000Z"));
            }
            writeln!(file, "{row}").unwrap();
        }
        file.set_modified(UNIX_EPOCH + Duration::from_secs(modified))
            .unwrap();
        id
    }

    fn user(text: &str) -> Value {
        json!({"type":"user","parentUuid":null,"entrypoint":"cli","message":{"role":"user","content":text}})
    }

    fn titles(sessions: &[Value]) -> Vec<(String, Option<String>)> {
        sessions
            .iter()
            .map(|session| {
                (
                    session["threadId"].as_str().unwrap().to_owned(),
                    session["title"].as_str().map(str::to_owned),
                )
            })
            .collect()
    }

    /// Each case as `claude --resume` 2.1.339 shows it, checked in its own list.
    #[test]
    fn a_session_is_titled_as_claude_code_resume_titles_it() {
        let config = std::env::temp_dir().join(format!("stoa-claude-list-{}", Uuid::now_v7()));
        let cwd = config.join("work.한글");
        fs::create_dir_all(&cwd).unwrap();
        let custom = json!({"type":"custom-title","customTitle":"Custom"});
        let ai = |title: &str| json!({"type":"ai-title","aiTitle":title});
        let summary = json!({"type":"summary","summary":"Summary","leafUuid":"x"});
        let last = json!({"type":"last-prompt","lastPrompt":"Last prompt"});
        let cases: Vec<(Vec<Value>, Option<&str>)> = vec![
            (
                vec![user("First"), custom.clone(), ai("AI")],
                Some("Custom"),
            ),
            (
                vec![
                    user("First"),
                    json!({"type":"custom-title","customTitle":"Old"}),
                    custom.clone(),
                ],
                Some("Custom"),
            ),
            (
                vec![
                    user("First"),
                    json!({"type":"custom-title","customTitle":""}),
                    ai("AI"),
                ],
                Some("AI"),
            ),
            (vec![user("First"), ai("AI"), last.clone()], Some("AI")),
            (
                vec![user("First"), summary.clone(), last.clone()],
                Some("Summary"),
            ),
            (vec![user("First"), last.clone()], Some("Last prompt")),
            (vec![summary.clone()], Some("Summary")),
            (
                vec![user(
                    "<command-name>/clear</command-name>\n<command-message>clear</command-message>",
                )],
                Some("/clear"),
            ),
            (
                vec![
                    user("<command-name>/model</command-name>"),
                    user("No response requested."),
                ],
                Some("No response requested."),
            ),
            (
                vec![user("<system-reminder>x</system-reminder>"), user("Real")],
                Some("Real"),
            ),
            (
                vec![user("[Request interrupted by user]"), user("After")],
                Some("After"),
            ),
            (
                vec![user("<bash-input>ls -la</bash-input>")],
                Some("! ls -la"),
            ),
            (vec![user("one\ntwo")], Some("one two")),
            (
                vec![
                    json!({"type":"user","parentUuid":null,"isMeta":true,"message":{"role":"user","content":"Meta"}}),
                ],
                None,
            ),
        ];
        for (rows, title) in cases {
            let id = session(&config, &cwd, &rows, 100);
            let listed = load_sessions(
                &config,
                Some(&cwd),
                Listing::Resume,
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap();
            let found = listed
                .iter()
                .find(|session| session["threadId"] == id.as_str())
                .unwrap();
            assert_eq!(found["title"].as_str(), title, "{rows:?}");
            fs::remove_file(
                config
                    .join("projects")
                    .join(project_name(&cwd))
                    .join(format!("{id}.jsonl")),
            )
            .unwrap();
        }
        fs::remove_dir_all(&config).unwrap();
    }

    #[test]
    fn the_list_leaves_out_what_claude_code_resume_leaves_out_and_orders_by_last_message() {
        let config = std::env::temp_dir().join(format!("stoa-claude-list-{}", Uuid::now_v7()));
        let cwd = config.join("work");
        let other = config.join("other");
        fs::create_dir_all(&cwd).unwrap();
        let reply = |time: &str| json!({"type":"assistant","parentUuid":"p","timestamp":time,"message":{"id":"m","role":"assistant","content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn"}});
        // Shown at its last message (12-03), earlier than the file's time.
        let older = session(
            &config,
            &cwd,
            &[user("Older"), reply("2026-12-03T00:00:00.000Z")],
            1_900_000_000,
        );
        // Shown at the file's time, earlier than a message from the future.
        let newer = session(
            &config,
            &cwd,
            &[user("Newer"), reply("2099-01-01T00:00:00.000Z")],
            1_796_428_800,
        );
        // Shown at the same time as `older`; the newer file comes first.
        let older_file = session(
            &config,
            &cwd,
            &[user("Older file"), reply("2026-12-03T00:00:00.000Z")],
            1_800_000_000,
        );
        let program = session(
            &config,
            &cwd,
            &[
                json!({"type":"user","parentUuid":null,"entrypoint":"sdk-ts","message":{"role":"user","content":"Program"}}),
            ],
            100,
        );
        let subagent = session(
            &config,
            &cwd,
            &[
                json!({"type":"user","parentUuid":null,"isSidechain":true,"message":{"role":"user","content":"Subagent"}}),
            ],
            100,
        );
        let target = session(
            &config,
            &cwd,
            &[user("Target"), reply("2026-12-01T00:00:00.000Z")],
            100,
        );
        let continued = session(
            &config,
            &cwd,
            &[
                user("Continued"),
                json!({"type":"continued-in","continuedInSessionId":target}),
            ],
            100,
        );
        let commands_only = session(
            &config,
            &cwd,
            &[
                json!({"type":"system","subtype":"local_command","parentUuid":null,"content":"<command-name>/model</command-name>"}),
            ],
            100,
        );
        let settings_only = session(
            &config,
            &cwd,
            &[json!({"type":"permission-mode","permissionMode":"default"})],
            100,
        );
        let resumed = session(
            &config,
            &cwd,
            &[
                user("Resumed"),
                json!({"type":"continued-in","continuedInSessionId":target}),
                reply("2026-12-01T00:00:00.000Z"),
            ],
            100,
        );
        let elsewhere = session(&config, &other, &[user("Elsewhere")], 100);
        let folder = config.join("projects").join(project_name(&cwd));
        fs::write(
            folder.join("not-a-session.jsonl"),
            format!("{}\n", user("Not a session")),
        )
        .unwrap();
        let empty = Uuid::new_v4().to_string();
        let empty_file = fs::File::create(folder.join(format!("{empty}.jsonl"))).unwrap();
        empty_file
            .set_modified(UNIX_EPOCH + Duration::from_secs(100))
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let resume = load_sessions(&config, Some(&cwd), Listing::Resume, deadline).unwrap();
        let every = load_sessions(&config, Some(&cwd), Listing::Every, deadline).unwrap();
        let all = load_sessions(&config, None, Listing::Resume, deadline).unwrap();
        fs::remove_dir_all(&config).unwrap();
        let ids = |sessions: &[Value]| {
            titles(sessions)
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            ids(&resume)[..3],
            [newer.clone(), older.clone(), older_file]
        );
        assert_eq!(resume[1]["updatedAt"], 1_796_256_000_000_i64);
        assert_eq!(resume[0]["updatedAt"], 1_796_428_800_000_i64);
        let resume = ids(&resume);
        for kept in [&target, &resumed, &empty, &settings_only] {
            assert!(resume.contains(kept), "{kept} kept");
        }
        for left_out in [&program, &subagent, &continued, &commands_only, &elsewhere] {
            assert!(!resume.contains(left_out), "{left_out} left out");
        }
        let every = ids(&every);
        for kept in [&program, &subagent, &continued] {
            assert!(every.contains(kept), "{kept} found by its ID");
        }
        assert!(ids(&all).contains(&elsewhere));
        assert!(!ids(&all).contains(&empty), "no directory to resume it in");
    }

    #[test]
    fn a_long_transcript_is_read_at_its_start_and_end_only() {
        let config = std::env::temp_dir().join(format!("stoa-claude-list-{}", Uuid::now_v7()));
        let cwd = config.join("work");
        fs::create_dir_all(&cwd).unwrap();
        let filler = json!({"type":"progress","data":"f".repeat(140_000)});
        let head_title = session(
            &config,
            &cwd,
            &[
                user("First"),
                json!({"type":"custom-title","customTitle":"At the start"}),
                filler.clone(),
            ],
            100,
        );
        let middle_title = session(
            &config,
            &cwd,
            &[
                user("First"),
                filler.clone(),
                json!({"type":"custom-title","customTitle":"In the middle"}),
                filler.clone(),
            ],
            100,
        );
        let long_prompt = Uuid::new_v4().to_string();
        // As Claude Code writes it: the record's type before its message.
        fs::write(
            config
                .join("projects")
                .join(project_name(&cwd))
                .join(format!("{long_prompt}.jsonl")),
            format!(
                "{{\"parentUuid\":null,\"cwd\":{},\"type\":\"user\",\"message\":{{\"role\":\"user\",\"content\":\"Pasted {}\"}}}}\n",
                json!(cwd),
                "p".repeat(70_000)
            ),
        )
        .unwrap();
        let listed = load_sessions(
            &config,
            Some(&cwd),
            Listing::Resume,
            Instant::now() + Duration::from_secs(5),
        )
        .unwrap();
        fs::remove_dir_all(&config).unwrap();
        let title = |id: &str| {
            listed
                .iter()
                .find(|session| session["threadId"] == id)
                .unwrap()["title"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        assert_eq!(title(&head_title), "At the start");
        assert_eq!(title(&middle_title), "First");
        assert_eq!(title(&long_prompt), format!("Pasted {}…", "p".repeat(193)));
    }
}
