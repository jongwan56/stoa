//! File discovery for the Composer, file links, and work Panes.
use super::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashSet, VecDeque},
    fs,
    path::{Component, Path},
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, OnceCell, Semaphore};

const DISCOVERY_DEPTH: usize = 12;
const DISCOVERY_LIMIT: usize = 20_000;
const GIT_IGNORE_TTL: Duration = Duration::from_secs(8);
const GIT_IGNORE_CACHES: usize = 256;
static FILESYSTEM: Semaphore = Semaphore::const_new(2);
type IgnoredPaths = HashSet<PathBuf>;
type IgnoreCache = VecDeque<(PathBuf, Instant, Arc<OnceCell<IgnoredPaths>>)>;
static GIT_IGNORES: LazyLock<Mutex<IgnoreCache>> = LazyLock::new(|| Mutex::new(VecDeque::new()));

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Suggestions {
    request_id: String,
    query: String,
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    include_files: bool,
    #[serde(default = "enabled")]
    include_directories: bool,
    #[serde(default)]
    match_mode: MatchMode,
    #[serde(default = "suggestion_limit")]
    limit: usize,
}

fn enabled() -> bool {
    true
}

fn suggestion_limit() -> usize {
    30
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum MatchMode {
    #[default]
    Fuzzy,
    Suffix,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Directory,
    File,
}

#[derive(Serialize, PartialEq, Eq)]
struct Entry {
    path: String,
    kind: Kind,
}

struct Search {
    cwd: PathBuf,
    home: PathBuf,
    query: String,
    files: bool,
    directories: bool,
    workspace: bool,
    match_mode: MatchMode,
    limit: usize,
}

pub(super) async fn suggestions(value: &Value) -> DaemonResult<Value> {
    let request: Suggestions = serde_json::from_value(value.clone()).map_err(|error| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.files.searchRequestInvalid",
            error = error
        ))
    })?;
    if !(1..=100).contains(&request.limit) {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.files.searchLimit"
        )));
    }
    let home = home().await;
    let cwd = request.cwd.trim();
    let workspace = !cwd.is_empty();
    let cwd = match cwd {
        "" | "~" => home.clone(),
        _ => cwd
            .strip_prefix("~/")
            .or_else(|| cfg!(windows).then(|| cwd.strip_prefix("~\\")).flatten())
            .map_or_else(|| PathBuf::from(cwd), |tail| home.join(tail)),
    };
    let entries = search(Search {
        cwd,
        home,
        query: request.query,
        files: request.include_files,
        directories: request.include_directories,
        workspace,
        match_mode: request.match_mode,
        limit: request.limit,
    })
    .await?;
    let directories = entries
        .iter()
        .filter_map(|entry| (entry.kind == Kind::Directory).then_some(entry.path.as_str()))
        .collect::<Vec<_>>();
    Ok(
        json!({"messages":[{"type":"directory_suggestions_response","payload":{
            "requestId": request.request_id, "directories": directories, "entries": entries, "error": null
        }}]}),
    )
}

pub(super) async fn composer(cwd: PathBuf, query: &Value) -> DaemonResult<Value> {
    let query = query.as_str().unwrap_or_default().to_owned();
    let entries = search(Search {
        cwd,
        home: home().await,
        query,
        files: true,
        directories: false,
        workspace: true,
        match_mode: MatchMode::Fuzzy,
        limit: 50,
    })
    .await?;
    Ok(json!(entries))
}

pub(super) async fn home() -> PathBuf {
    let login = crate::login_path::current().await;
    login
        .env
        .get("HOME")
        .map(PathBuf::from)
        .or_else(|| directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

async fn search(search: Search) -> DaemonResult<Vec<Entry>> {
    let configured_root = absolute(&search.cwd)?;
    let root = {
        let configured_root = configured_root.clone();
        blocking(move || {
            canonical(&configured_root)
                .ok()
                .filter(|path| path.is_dir())
        })
        .await?
    };
    let Some(root) = root else {
        return Ok(Vec::new());
    };
    if !search.files && !search.directories {
        return Ok(Vec::new());
    }
    let ignored = if search.workspace {
        Some(ignored_paths(&root).await)
    } else {
        None
    };
    blocking(move || {
        discover(
            search,
            configured_root,
            root,
            ignored.as_deref().and_then(OnceCell::get),
        )
    })
    .await
}

pub(super) async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> T + Send + 'static,
) -> DaemonResult<T> {
    let permit = FILESYSTEM
        .acquire()
        .await
        .expect("search semaphore stays open");
    stoa_text::spawn_blocking(move || {
        let _permit = permit;
        task()
    })
    .await
    .map_err(|error| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.files.searchStopped",
            error = error
        ))
    })
}

async fn ignored_paths(root: &Path) -> Arc<OnceCell<IgnoredPaths>> {
    let cache = {
        let mut entries = GIT_IGNORES.lock().await;
        let now = Instant::now();
        entries.retain(|(_, expiry, _)| *expiry > now);
        if let Some((_, _, cache)) = entries.iter().find(|(path, _, _)| path == root) {
            Arc::clone(cache)
        } else {
            let cache = Arc::new(OnceCell::new());
            if entries.len() == GIT_IGNORE_CACHES {
                entries.pop_front();
            }
            entries.push_back((root.to_path_buf(), now + GIT_IGNORE_TTL, Arc::clone(&cache)));
            cache
        }
    };
    cache
        .get_or_init(|| async {
            crate::git::run_git(
                root,
                &[
                    "ls-files",
                    "-o",
                    "-i",
                    "--directory",
                    "--exclude-standard",
                    "-z",
                ],
                Duration::from_secs(10),
            )
            .await
            .unwrap_or_default()
            .split('\0')
            .filter(|path| !path.is_empty())
            .map(|path| root.join(path.trim_end_matches('/')))
            .collect()
        })
        .await;
    cache
}

pub(super) fn absolute(path: &Path) -> std::io::Result<PathBuf> {
    let mut result = PathBuf::new();
    for component in std::path::absolute(path)?.components() {
        match component {
            Component::ParentDir => {
                result.pop();
            }
            Component::CurDir => {}
            component => result.push(component),
        }
    }
    Ok(result)
}

pub(crate) fn canonical(path: &Path) -> std::io::Result<PathBuf> {
    let path = path.canonicalize()?;
    #[cfg(windows)]
    if let Some(text) = path.to_str() {
        if let Some(share) = text.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{share}")));
        }
        if let Some(drive) = text.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(drive));
        }
    }
    Ok(path)
}

fn posix(path: &Path) -> String {
    path.to_string_lossy()
        .replace(std::path::MAIN_SEPARATOR, "/")
}

struct Plan {
    term: String,
    path_query: bool,
    parent: PathBuf,
    children: bool,
    exact: bool,
}

impl Plan {
    fn parse(search: &Search, configured_root: &Path, root: &Path) -> Option<Self> {
        let mut query = search.query.trim().replace('\\', "/");
        let mut rooted = false;
        let mut children = false;
        if !search.workspace && (query == "~" || query.starts_with("~/")) {
            rooted = true;
            query = query[1..].trim_start_matches('/').into();
        }
        if Path::new(&query).is_absolute() {
            rooted = true;
            let crawl_from_fs_root = root.parent().is_none();
            let had_trailing_slash = query.ends_with('/');
            let typed = absolute(Path::new(&query)).ok()?;
            let relative = typed
                .strip_prefix(root)
                .or_else(|_| typed.strip_prefix(configured_root))
                .ok()?;
            query = posix(relative);
            children = crawl_from_fs_root && !query.is_empty() && !query.contains('/');
            if had_trailing_slash && !query.is_empty() {
                query.push('/');
            }
        }
        if query.starts_with("./") {
            rooted = true;
            query = query[2..].trim_start_matches('/').into();
        }
        if query == "." {
            rooted = true;
            query.clear();
        }
        while query.contains("//") {
            query = query.replace("//", "/");
        }
        if query.is_empty() && !rooted && !search.workspace {
            return None;
        }
        let path_query = rooted || (search.workspace && query.contains('/'));
        let exact = path_query && (!search.workspace || search.match_mode == MatchMode::Suffix);
        let parent = if children {
            PathBuf::from(query.trim_end_matches('/'))
        } else if rooted && !search.workspace {
            PathBuf::from(query.rsplit_once('/').map_or("", |(parent, _)| parent))
        } else {
            PathBuf::new()
        };
        Some(Self {
            path_query,
            children: children || query.is_empty(),
            exact: exact || children,
            term: query,
            parent,
        })
    }
}

fn discover(
    search: Search,
    configured: PathBuf,
    root: PathBuf,
    ignored: Option<&IgnoredPaths>,
) -> Vec<Entry> {
    let Some(plan) = Plan::parse(&search, &configured, &root) else {
        return Vec::new();
    };
    let library = if cfg!(target_os = "macos") {
        canonical(&search.home.join("Library"))
            .ok()
            .filter(|path| !root.starts_with(path))
    } else {
        None
    };
    let mut browser = Discovery {
        search,
        root,
        plan,
        library,
        ignored,
    };
    browser.run()
}

struct Discovery<'a> {
    search: Search,
    root: PathBuf,
    plan: Plan,
    library: Option<PathBuf>,
    ignored: Option<&'a IgnoredPaths>,
}

impl Discovery<'_> {
    fn run(&mut self) -> Vec<Entry> {
        let exact = self.exact();
        if self.search.limit == 1
            && let Some(exact) = exact
        {
            return vec![exact];
        }
        let (visible, path) = self.start();
        let mut children_only = self.plan.children;
        if self
            .library
            .as_ref()
            .is_some_and(|library| path.starts_with(library))
        {
            children_only = true;
            self.library = None;
        }
        let mut found =
            if children_only && !self.plan.parent.as_os_str().is_empty() && visible == self.root {
                Vec::new()
            } else {
                self.walk(visible, path, children_only)
            };
        found.sort_unstable();
        let mut entries = Vec::with_capacity(self.search.limit);
        if let Some(exact) = exact {
            entries.push(exact);
        }
        for (_, _, kind, _, path) in found {
            if entries.len() >= self.search.limit {
                break;
            }
            let entry = self.entry(&path, kind);
            if entries.first() != Some(&entry) {
                entries.push(entry);
            }
        }
        entries
    }

    fn exact(&self) -> Option<Entry> {
        if !self.plan.exact || self.plan.term.is_empty() {
            return None;
        }
        let visible = absolute(&self.root.join(&self.plan.term)).ok()?;
        if !visible.starts_with(&self.root) {
            return None;
        }
        let physical = canonical(&visible).ok()?;
        if !physical.starts_with(&self.root) {
            return None;
        }
        let kind = kind(fs::metadata(physical).ok()?.file_type())?;
        self.includes(kind).then(|| self.entry(&visible, kind))
    }

    fn start(&self) -> (PathBuf, PathBuf) {
        let visible = self.root.join(&self.plan.parent);
        if self.plan.parent.as_os_str().is_empty() {
            return (self.root.clone(), self.root.clone());
        }
        if let Ok(visible) = absolute(&visible)
            && visible.starts_with(&self.root)
            && let Ok(path) = canonical(&visible)
            && path.starts_with(&self.root)
            && path.is_dir()
        {
            return (visible, path);
        }
        (self.root.clone(), self.root.clone())
    }

    fn includes(&self, kind: Kind) -> bool {
        match kind {
            Kind::Directory => self.search.directories,
            Kind::File => self.search.files,
        }
    }

    fn entry(&self, path: &Path, kind: Kind) -> Entry {
        Entry {
            path: if self.search.workspace {
                posix(
                    path.strip_prefix(&self.root)
                        .expect("workspace search stays inside its root"),
                )
            } else {
                path.to_string_lossy().into_owned()
            },
            kind,
        }
    }

    fn excluded(&self, path: &Path, symlink: bool) -> bool {
        if self
            .library
            .as_ref()
            .is_some_and(|library| path.starts_with(library))
        {
            return true;
        }
        self.ignored.is_some_and(|ignored| {
            ignored.contains(path)
                || (symlink
                    && path
                        .ancestors()
                        .take_while(|path| *path != self.root)
                        .any(|parent| ignored.contains(parent)))
        })
    }

    fn walk(&self, visible: PathBuf, path: PathBuf, children_only: bool) -> Vec<Candidate> {
        if children_only && self.excluded(&path, true) {
            return Vec::new();
        }
        let mut visited = HashSet::from([path.clone()]);
        let mut directories = VecDeque::from([(visible, path, 1)]);
        let mut found = Vec::new();
        let query = self.plan.term.to_lowercase();
        let mut scanned = 0;
        let mut confident_match = false;
        while let Some((visible, path, depth)) = directories.pop_front() {
            let Ok(entries) = fs::read_dir(path) else {
                continue;
            };
            let mut entries: Vec<_> = entries.flatten().collect();
            entries.sort_by_cached_key(|entry| entry.file_name().to_string_lossy().to_lowercase());
            for entry in entries {
                let name = entry.file_name();
                let text = name.to_string_lossy();
                let hidden = text.starts_with('.');
                let Ok(file_type) = entry.file_type() else {
                    continue;
                };
                let symlink = file_type.is_symlink();
                let path = if symlink {
                    match canonical(&entry.path()) {
                        Ok(path) if path.starts_with(&self.root) => path,
                        _ => continue,
                    }
                } else {
                    entry.path()
                };
                if self.excluded(&path, symlink) {
                    continue;
                }
                let entry_kind = if symlink {
                    fs::metadata(&path)
                        .ok()
                        .and_then(|info| kind(info.file_type()))
                } else {
                    kind(file_type)
                };
                let Some(entry_kind) = entry_kind else {
                    continue;
                };
                if entry_kind == Kind::Directory && !directory_visible(&text, self.search.workspace)
                    || entry_kind == Kind::File && (hidden || !self.search.files)
                {
                    continue;
                }
                let shown = visible.join(name);
                if !hidden && self.includes(entry_kind) {
                    let relative = posix(
                        shown
                            .strip_prefix(&self.root)
                            .expect("discovered child stays inside root"),
                    );
                    if let Some(rank) = rank(&query, &relative, &self.plan, &self.search) {
                        confident_match |= rank.0 < 4 || (rank.0 == 4 && rank.3 <= 2 * query.len());
                        let depth = relative.split('/').count();
                        found.push((
                            rank,
                            depth,
                            entry_kind,
                            relative.to_lowercase(),
                            shown.clone(),
                        ));
                    }
                }
                scanned += 1;
                if !children_only
                    && (scanned >= DISCOVERY_LIMIT
                        || (!self.search.workspace && scanned >= 5_000 && confident_match))
                {
                    return found;
                }
                if entry_kind == Kind::Directory
                    && !children_only
                    && depth < DISCOVERY_DEPTH
                    && visited.insert(path.clone())
                {
                    directories.push_back((shown, path, depth + 1));
                }
            }
        }
        found
    }
}

fn kind(file_type: fs::FileType) -> Option<Kind> {
    if file_type.is_dir() {
        Some(Kind::Directory)
    } else if file_type.is_file() {
        Some(Kind::File)
    } else {
        None
    }
}

fn directory_visible(name: &str, workspace: bool) -> bool {
    if name.starts_with('.') {
        return workspace
            && matches!(
                name,
                ".agents" | ".claude" | ".codex" | ".cursor" | ".github" | ".opencode" | ".vscode"
            );
    }
    !matches!(
        name,
        "node_modules"
            | "venv"
            | "env"
            | "virtualenv"
            | "dist"
            | "build"
            | "target"
            | "out"
            | "coverage"
            | "vendor"
            | "__pycache__"
    )
}

type Rank = (u8, usize, usize, usize);
type Candidate = (Rank, usize, Kind, String, PathBuf);
const NO_POSITION: usize = usize::MAX;

fn rank(query: &str, relative: &str, plan: &Plan, search: &Search) -> Option<Rank> {
    if query.is_empty() {
        return Some((
            if plan.path_query { 5 } else { 3 },
            NO_POSITION,
            NO_POSITION,
            NO_POSITION,
        ));
    }
    let relative = relative.to_lowercase();
    if search.match_mode == MatchMode::Suffix {
        let query = query.trim_end_matches('/');
        if relative != query
            && !relative
                .strip_suffix(query)
                .is_some_and(|prefix| prefix.ends_with('/'))
        {
            return None;
        }
    }
    if !plan.path_query {
        let segments = relative.split('/').collect::<Vec<_>>();
        let name = segments.last().copied().unwrap_or_default();
        let fuzzy = subsequence(query, name, false)
            .map(|(first, spread)| first + spread - query.chars().count());
        let offset = relative.find(query).unwrap_or(NO_POSITION);
        for tier in 0..3 {
            if let Some(at) = segments.iter().position(|segment| match tier {
                0 => *segment == query,
                1 => segment.starts_with(query),
                _ => segment.contains(query),
            }) {
                return Some((tier, at, offset, fuzzy.unwrap_or(NO_POSITION)));
            }
        }
        if relative.starts_with(query) || (!search.workspace && offset != NO_POSITION) {
            return Some((3, NO_POSITION, offset, fuzzy.unwrap_or(NO_POSITION)));
        }
        if let Some(fuzzy) = fuzzy {
            return Some((4, NO_POSITION, offset, fuzzy));
        }
    }
    let matched = score_path(query, &relative);
    if let Some((tier, offset, span)) = matched {
        Some((tier.min(4), NO_POSITION, offset, span))
    } else if search.match_mode == MatchMode::Suffix {
        Some((5, NO_POSITION, NO_POSITION, NO_POSITION))
    } else {
        None
    }
}

fn score_path(query: &str, text: &str) -> Option<(u8, usize, usize)> {
    score_text(query, text).or_else(|| {
        let query = query
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .collect::<String>();
        if query.is_empty() {
            return None;
        }
        let (positions, text): (Vec<_>, String) = text
            .char_indices()
            .filter(|(_, character)| character.is_ascii_alphanumeric())
            .unzip();
        let (tier, offset, span) = score_text(&query, &text)?;
        Some((tier, positions[offset], span))
    })
}

fn score_text(query: &str, text: &str) -> Option<(u8, usize, usize)> {
    if query == text {
        return Some((0, 0, NO_POSITION));
    }
    let bytes = text.as_bytes();
    let substring = text
        .char_indices()
        .filter_map(|(at, _)| {
            if !text[at..].starts_with(query) {
                return None;
            }
            let boundary =
                |value: Option<&u8>| value.is_none_or(|byte| !byte.is_ascii_alphanumeric());
            let left = at == 0 || boundary(bytes.get(at - 1));
            let right = boundary(bytes.get(at + query.len()));
            let tier = match (left, right, at == 0) {
                (true, true, _) => 1,
                (_, _, true) => 2,
                (true, _, _) => 3,
                _ => 4,
            };
            Some((tier, at, NO_POSITION))
        })
        .min();
    substring.or_else(|| subsequence(query, text, true).map(|(first, width)| (5, first, width)))
}

fn subsequence(query: &str, text: &str, one_word: bool) -> Option<(usize, usize)> {
    let mut expected = query.chars().peekable();
    let mut first = None;
    for (at, character) in text.chars().enumerate() {
        if one_word && character.is_whitespace() {
            expected = query.chars().peekable();
            first = None;
        } else if expected.next_if_eq(&character).is_some() {
            let start = *first.get_or_insert(at);
            if expected.peek().is_none() {
                return Some((start, at - start + 1));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("stoa-search-{}", Uuid::now_v7()));
            fs::create_dir(&path).unwrap();
            Self(canonical(&path).unwrap())
        }

        fn write(&self, path: &str) {
            let path = self.0.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, []).unwrap();
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn searches_files_without_agent_runtime_and_filters_git_ignored_paths() {
        let root = Temp::new();
        crate::git::run_git(&root.0, &["init", "-q"], Duration::from_secs(5))
            .await
            .unwrap();
        root.write("packages/core/agent-turn.tsx");
        root.write(".claude/turn-helper.md");
        root.write(".hidden-turn");
        root.write("generated/private-turn.ts");
        fs::write(root.0.join(".gitignore"), "generated/\n").unwrap();
        let results = composer(root.0.clone(), &json!("turn")).await.unwrap();
        assert_eq!(
            results,
            json!([
                {"path": ".claude/turn-helper.md", "kind": "file"},
                {"path": "packages/core/agent-turn.tsx", "kind": "file"}
            ])
        );
        let exact = suggestions(&json!({
            "query": "generated/private-turn.ts", "cwd": root.0, "requestId": "open",
            "includeFiles": true, "includeDirectories": false, "matchMode": "suffix", "limit": 1
        }))
        .await
        .unwrap();
        assert_eq!(
            exact,
            json!({"messages": [{"type": "directory_suggestions_response", "payload":{
                "directories": [], "entries": [{"path": "generated/private-turn.ts", "kind": "file"}],
                "requestId": "open", "error": null
            }}]})
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn never_returns_a_link_to_an_outside_tree() {
        let root = Temp::new();
        let outside = Temp::new();
        outside.write("secret-preview.txt");
        std::os::unix::fs::symlink(&outside.0, root.0.join("link")).unwrap();
        let paths = composer(root.0.clone(), &json!("preview")).await.unwrap();
        assert_eq!(paths, json!([]));
        let result = suggestions(&json!({
            "query": "./link/secret-preview.txt", "cwd": root.0, "requestId": "open",
            "includeFiles": true, "includeDirectories": false, "matchMode": "suffix"
        }))
        .await
        .unwrap();
        assert_eq!(result["messages"][0]["payload"]["entries"], json!([]));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn avoids_library_in_discovery_and_allows_an_explicit_search_inside_it() {
        let home = Temp::new();
        home.write("Projects/needle-project.txt");
        home.write("Library/Preferences/needle-library.txt");
        let input = |cwd| Search {
            cwd,
            home: home.0.clone(),
            query: "needle".into(),
            files: true,
            directories: false,
            workspace: true,
            match_mode: MatchMode::Fuzzy,
            limit: 50,
        };
        let entries = search(input(home.0.clone())).await.unwrap();
        assert_eq!(
            json!(entries),
            json!([{"path": "Projects/needle-project.txt", "kind": "file"}])
        );
        let entries = search(input(home.0.join("Library"))).await.unwrap();
        assert_eq!(
            json!(entries),
            json!([{"path": "Preferences/needle-library.txt", "kind": "file"}])
        );
    }
}
