use super::*;
use crate::error::Message;
use std::collections::{HashMap, VecDeque};
use std::sync::LazyLock;
use stoa_protocol::{GIT_TRANSFER_OPERATION_TIMEOUT, GIT_TRANSFER_TIMEOUT};
use tokio::sync::Mutex;

fn valid_oid(oid: &str) -> bool {
    matches!(oid.len(), 40 | 64) && oid.bytes().all(|c| c.is_ascii_hexdigit())
}

pub(super) async fn workbench(path: &Path, limit: u32) -> DaemonResult<GitResult> {
    let GitResult::History {
        commits,
        branch,
        has_more,
        ..
    } = Box::pin(query_inner(path, GitQuery::History { limit })).await?
    else {
        unreachable!()
    };
    let head = git(path, &["rev-parse", "--verify", "HEAD"])
        .await
        .unwrap_or_default()
        .trim()
        .to_owned();
    let raw = git(
        path,
        &[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(*objectname)%00%(HEAD)",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
    )
    .await?;
    let refs = raw
        .lines()
        .filter_map(|line| {
            let parts: Vec<_> = line.split('\0').collect();
            if parts.len() != 4 {
                return None;
            }
            let (kind, name) = if let Some(v) = parts[0].strip_prefix("refs/heads/") {
                ("local", v)
            } else if let Some(v) = parts[0].strip_prefix("refs/remotes/") {
                ("remote", v)
            } else {
                ("tag", parts[0].strip_prefix("refs/tags/")?)
            };
            Some(GitRef {
                name: name.into(),
                oid: if parts[2].is_empty() {
                    parts[1]
                } else {
                    parts[2]
                }
                .into(),
                kind: kind.into(),
                current: parts[3] == "*",
            })
        })
        .collect();
    let remotes = git(path, &["remote"])
        .await?
        .lines()
        .map(str::to_owned)
        .collect();
    let upstream = git(
        path,
        &[
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            "@{upstream}",
        ],
    )
    .await
    .ok()
    .map(|v| v.trim().to_owned());
    let counts = if upstream.is_some() {
        git(
            path,
            &["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
        )
        .await
        .unwrap_or_default()
    } else {
        String::new()
    };
    let mut counts = counts
        .split_whitespace()
        .filter_map(|v| v.parse::<u32>().ok());
    let ahead = counts.next().unwrap_or(0);
    let behind = counts.next().unwrap_or(0);
    let (staged, unstaged) = status_files(path).await?;
    Ok(GitResult::Workbench {
        commits,
        branch,
        head,
        refs,
        remotes,
        upstream,
        ahead,
        behind,
        staged: listed(staged),
        unstaged: listed(unstaged),
        has_more,
    })
}

struct Change {
    file: GitFile,
    from: Option<String>,
}

fn listed(changes: Vec<Change>) -> Vec<GitFile> {
    changes.into_iter().map(|change| change.file).collect()
}

fn rename_path<'a>(parts: &mut impl Iterator<Item = &'a str>) -> DaemonResult<&'a str> {
    parts
        .next()
        .filter(|path| !path.is_empty())
        .ok_or_else(|| DaemonError::configuration("missing path in Git rename"))
}

async fn status_files(path: &Path) -> DaemonResult<(Vec<Change>, Vec<Change>)> {
    let status = git(
        path,
        &[
            "status",
            "--porcelain=v1",
            "--renames",
            "-z",
            "--untracked-files=all",
        ],
    )
    .await?;
    let mut parts = status.split('\0');
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    while let Some(entry) = parts.next() {
        if entry.len() < 4 {
            continue;
        }
        let x = entry.as_bytes()[0];
        let y = entry.as_bytes()[1];
        let name = &entry[3..];
        // Porcelain -z puts the destination first, unlike diff-tree -z.
        let mut change = |code: u8| -> DaemonResult<Change> {
            let from = match code {
                b'R' | b'C' => Some(rename_path(&mut parts)?.to_owned()),
                _ => None,
            };
            Ok(Change {
                file: GitFile {
                    path: name.into(),
                    status: (code as char).to_string(),
                },
                from,
            })
        };
        if x != b' ' && x != b'?' {
            staged.push(change(x)?);
        }
        if y != b' ' {
            unstaged.push(change(y)?);
        }
    }
    Ok((staged, unstaged))
}

async fn parent(path: &Path, oid: &str) -> DaemonResult<Option<String>> {
    if !valid_oid(oid) {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemon.git.commitInvalid"
        )));
    }
    let parents = git(path, &["rev-list", "--parents", "--max-count=1", oid, "--"]).await?;
    Ok(parents.split_whitespace().nth(1).map(str::to_owned))
}

pub(super) async fn files(path: &Path, revision: &GitRevision) -> DaemonResult<Vec<GitFile>> {
    Ok(listed(changes(path, revision).await?))
}

async fn changes(path: &Path, revision: &GitRevision) -> DaemonResult<Vec<Change>> {
    match revision {
        GitRevision::Staged => Ok(status_files(path).await?.0),
        GitRevision::Unstaged => Ok(status_files(path).await?.1),
        GitRevision::Commit { oid } => {
            let base = parent(path, oid).await?;
            let mut args = vec![
                "diff-tree",
                "--no-commit-id",
                "--name-status",
                "--find-renames",
                "-r",
                "-z",
            ];
            if let Some(base) = &base {
                args.push(base);
            } else {
                args.push("--root");
            }
            args.extend([oid.as_str(), "--"]);
            let raw = git(path, &args).await?;
            let mut parts = raw.split('\0');
            let mut result = Vec::new();
            while let (Some(status), Some(name)) = (parts.next(), parts.next()) {
                if !name.is_empty() {
                    let (status, name, from) = if status.starts_with('R') {
                        ("R", rename_path(&mut parts)?, Some(name.to_owned()))
                    } else {
                        (status, name, None)
                    };
                    result.push(Change {
                        file: GitFile {
                            path: name.into(),
                            status: status.into(),
                        },
                        from,
                    });
                }
            }
            Ok(result)
        }
    }
}

pub(super) async fn file_diff(
    path: &Path,
    revision: &GitRevision,
    file: &str,
) -> DaemonResult<GitResult> {
    // Resolve only an exact entry from the requested snapshot; paths never become options/pathspecs.
    let entries = changes(path, revision).await?;
    let entry = entries
        .iter()
        .find(|v| v.file.path == file)
        .ok_or_else(|| DaemonError::said(stoa_protocol::agent_text!("daemon.git.fileChanged")))?;
    if entry.file.status == "?" {
        let root = path.canonicalize()?;
        let full = root.join(file);
        let meta = std::fs::symlink_metadata(&full)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Ok(GitResult::Diff {
                text: stoa_text::text!("daemon.git.fileTypeUnsupported"),
            });
        }
        let full = full.canonicalize()?;
        if !full.starts_with(root) || meta.len() > MAX_OUTPUT as u64 / 2 {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemon.git.fileTooLargeOrOutside"
            )));
        }
        let mut bytes = Vec::new();
        tokio::fs::File::open(full)
            .await?
            .take((MAX_OUTPUT / 2 + 1) as u64)
            .read_to_end(&mut bytes)
            .await?;
        if bytes.len() > MAX_OUTPUT / 2 {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemon.git.fileTooLarge"
            )));
        }
        if bytes.contains(&0) {
            return Ok(GitResult::Diff {
                text: stoa_text::text!("daemon.git.binaryFile"),
            });
        }
        let content = String::from_utf8_lossy(&bytes);
        return Ok(GitResult::Diff {
            text: format!(
                "@@ -0,0 +1,{} @@\n{}",
                content.lines().count(),
                content
                    .lines()
                    .map(|v| format!("+{v}\n"))
                    .collect::<String>()
            ),
        });
    }
    let literal = format!(":(literal){file}");
    let base;
    let mut args = vec![
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
        "--patch",
    ];
    match revision {
        GitRevision::Commit { oid } => {
            base = parent(path, oid).await?;
            if let Some(base) = &base {
                args.extend([base.as_str(), oid]);
            } else {
                args = vec![
                    "show",
                    "--format=",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--find-renames",
                    "--patch",
                    oid,
                ];
            }
        }
        GitRevision::Staged => args.push("--cached"),
        GitRevision::Unstaged => {}
    }
    args.extend(["--", &literal]);
    let source;
    if let Some(from) = &entry.from {
        source = format!(":(literal){from}");
        args.push(&source);
    }
    Ok(GitResult::Diff {
        text: git(path, &args).await?,
    })
}

// Only explicit clicks execute operations. Duplicate operation IDs never run twice in a process;
// no client/Server retry is made across a Daemon restart or uncertain network outcome.
static NETWORK: Mutex<()> = Mutex::const_new(());
/// A finished operation's outcome by operation ID, with the request it answered. It holds no
/// rendered words, so a repeated request reads it in the asking device's language.
type OperationCache = (
    HashMap<uuid::Uuid, (String, Result<(), Message>)>,
    VecDeque<uuid::Uuid>,
);
static OPERATIONS: LazyLock<Mutex<OperationCache>> =
    LazyLock::new(|| Mutex::new((HashMap::new(), VecDeque::new())));
pub(super) async fn network(
    path: &Path,
    action: GitNetworkAction,
    operation_id: uuid::Uuid,
    head: &str,
    branch: &str,
) -> GitResult {
    let Ok(_guard) = NETWORK.try_lock() else {
        return GitResult::Error {
            message: stoa_text::text!("daemon.git.networkBusy"),
        };
    };
    let key = format!("{}:{action:?}:{head}:{branch}", path.display());
    if let Some((saved_key, outcome)) = OPERATIONS.lock().await.0.get(&operation_id) {
        return if *saved_key == key {
            network_result(action, outcome)
        } else {
            GitResult::Error {
                message: stoa_text::text!("daemon.git.operationMismatch"),
            }
        };
    }
    let outcome = match tokio::time::timeout(
        GIT_TRANSFER_OPERATION_TIMEOUT,
        network_inner(path, action, head, branch),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemon.git.timedOut"
        ))),
    }
    .map_err(|error| error.message());
    let result = network_result(action, &outcome);
    let mut cache = OPERATIONS.lock().await;
    cache.0.insert(operation_id, (key, outcome));
    cache.1.push_back(operation_id);
    while cache.1.len() > 256 {
        if let Some(id) = cache.1.pop_front() {
            cache.0.remove(&id);
        }
    }
    result
}

/// The answer to a network operation, in the language of the work in progress.
fn network_result(action: GitNetworkAction, outcome: &Result<(), Message>) -> GitResult {
    match outcome {
        Ok(()) => GitResult::Operation {
            message: match action {
                GitNetworkAction::Fetch => stoa_text::text!("daemon.git.fetched"),
                GitNetworkAction::Pull => stoa_text::text!("daemon.git.pulled"),
                GitNetworkAction::Push => stoa_text::text!("daemon.git.pushed"),
            },
        },
        Err(message) => GitResult::Error {
            message: message.to_string(),
        },
    }
}

async fn network_inner(
    path: &Path,
    action: GitNetworkAction,
    head: &str,
    branch: &str,
) -> DaemonResult<()> {
    repository(path).await?;
    let current = git(path, &["rev-parse", "--verify", "HEAD"])
        .await
        .unwrap_or_default();
    let current_branch = git(path, &["symbolic-ref", "--short", "-q", "HEAD"])
        .await
        .unwrap_or_default();
    if current.trim() != head || current_branch.trim() != branch {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemon.git.headChanged"
        )));
    }
    if action == GitNetworkAction::Fetch {
        run_git(
            path,
            &["fetch", "--all", "--no-prune", "--no-recurse-submodules"],
            GIT_TRANSFER_TIMEOUT,
        )
        .await?;
        return Ok(());
    }
    if head.is_empty() || branch.is_empty() || branch == "Detached HEAD" {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemon.git.branchRequired"
        )));
    }
    let remote = git(
        path,
        &["config", "--get", &format!("branch.{branch}.remote")],
    )
    .await?;
    let target = git(
        path,
        &["config", "--get", &format!("branch.{branch}.merge")],
    )
    .await?;
    let remote = remote.trim();
    let target = target.trim();
    if remote.is_empty()
        || remote.starts_with('-')
        || !target.starts_with("refs/heads/")
        || target.lines().count() != 1
    {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemon.git.upstreamInvalid"
        )));
    }
    if action == GitNetworkAction::Pull {
        let (staged, unstaged) = status_files(path).await?;
        if !staged.is_empty() || !unstaged.is_empty() {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemon.git.pullLocalChanges"
            )));
        }
        run_git(
            path,
            &[
                "-c",
                "pull.rebase=false",
                "-c",
                "merge.autoStash=false",
                "pull",
                "--ff-only",
                "--no-rebase",
                "--no-autostash",
                "--no-recurse-submodules",
                remote,
                target,
            ],
            GIT_TRANSFER_TIMEOUT,
        )
        .await?;
        Ok(())
    } else {
        let refspec = format!("HEAD:{target}");
        run_git(
            path,
            &[
                "-c",
                "push.followTags=false",
                "-c",
                "push.recurseSubmodules=no",
                "push",
                "--porcelain",
                "--no-force",
                "--no-mirror",
                remote,
                &refspec,
            ],
            GIT_TRANSFER_TIMEOUT,
        )
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    async fn init(path: &Path) {
        std::fs::create_dir(path).unwrap();
        git(path, &["init", "-b", "main"]).await.unwrap();
        git(path, &["config", "user.name", "Git QA"]).await.unwrap();
        git(path, &["config", "user.email", "qa@example.invalid"])
            .await
            .unwrap();
    }
    async fn commit(path: &Path, message: &str) -> String {
        git(path, &["add", "."]).await.unwrap();
        git(path, &["commit", "--allow-empty", "-m", message])
            .await
            .unwrap();
        git(path, &["rev-parse", "HEAD"])
            .await
            .unwrap()
            .trim()
            .into()
    }
    #[tokio::test]
    async fn structured_files_include_both_index_and_worktree_and_literal_paths() {
        let root = std::env::temp_dir().join(format!("git-workbench-{}", uuid::Uuid::now_v7()));
        init(&root).await;
        std::fs::write(root.join("a [1].txt"), "base\n").unwrap();
        let oid = commit(&root, "initial").await;
        git(&root, &["tag", "-a", "v1", "-m", "release"])
            .await
            .unwrap();
        let GitResult::Workbench { refs, .. } = workbench(&root, 200).await.unwrap() else {
            panic!()
        };
        assert!(refs.iter().any(|r| r.kind == "tag" && r.oid == oid));
        std::fs::write(root.join("a [1].txt"), "staged\n").unwrap();
        git(&root, &["add", "."]).await.unwrap();
        std::fs::write(root.join("a [1].txt"), "unstaged\n").unwrap();
        std::fs::write(root.join("new\nname.txt"), "new\n").unwrap();
        let (staged, unstaged) = status_files(&root).await.unwrap();
        assert_eq!(staged[0].file.path, "a [1].txt");
        assert_eq!(unstaged.len(), 2);
        let GitResult::Diff { text } = file_diff(&root, &GitRevision::Staged, "a [1].txt")
            .await
            .unwrap()
        else {
            panic!()
        };
        assert!(text.contains("+staged"));
        assert!(!text.contains("+unstaged"));
        let GitResult::Diff { text } = file_diff(&root, &GitRevision::Unstaged, "a [1].txt")
            .await
            .unwrap()
        else {
            panic!()
        };
        assert!(text.contains("+unstaged"));
        let GitResult::Diff { text } = file_diff(&root, &GitRevision::Unstaged, "new\nname.txt")
            .await
            .unwrap()
        else {
            panic!()
        };
        assert!(text.contains("+new"));
        assert!(
            file_diff(&root, &GitRevision::Unstaged, "../outside")
                .await
                .is_err()
        );
        let files = files(&root, &GitRevision::Commit { oid }).await.unwrap();
        assert_eq!(files[0].path, "a [1].txt");
        git(&root, &["add", "."]).await.unwrap();
        commit(&root, "changes").await;
        git(&root, &["checkout", "--detach"]).await.unwrap();
        let detached = commit(&root, "detached").await;
        let GitResult::Workbench {
            commits,
            head,
            branch,
            ..
        } = workbench(&root, 200).await.unwrap()
        else {
            panic!()
        };
        assert_eq!(head, detached);
        assert_eq!(branch, "Detached HEAD");
        assert_eq!(commits[0].oid, detached);
        git(&root, &["mv", "a [1].txt", "moved.txt"]).await.unwrap();
        let check_rename = async |revision| {
            let GitResult::Diff { text } = file_diff(&root, &revision, "moved.txt").await.unwrap()
            else {
                panic!()
            };
            assert!(text.contains("rename from a [1].txt"), "{text}");
            assert!(text.contains("rename to moved.txt"));
        };
        check_rename(GitRevision::Staged).await;
        let oid = commit(&root, "rename").await;
        check_rename(GitRevision::Commit { oid }).await;
        std::fs::write(root.join("large"), vec![b'x'; MAX_OUTPUT * 2]).unwrap();
        commit(&root, "large").await;
        let error = git(&root, &["show", "HEAD:large"]).await.unwrap_err();
        assert_eq!(error.text().unwrap().kind, "daemon.git.outputTooLarge");
        std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn fetch_pull_push_are_explicit_bounded_and_reject_stale_dirty_diverged_state() {
        let root = std::env::temp_dir().join(format!("git-network-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir(&root).unwrap();
        let remote = root.join("remote.git");
        git(&root, &["init", "--bare", remote.to_str().unwrap()])
            .await
            .unwrap();
        let local = root.join("local");
        init(&local).await;
        std::fs::write(local.join("file"), "base\n").unwrap();
        let base = commit(&local, "base").await;
        git(
            &local,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        )
        .await
        .unwrap();
        git(&local, &["push", "-u", "origin", "main"])
            .await
            .unwrap();
        let writer = root.join("writer");
        git(
            &root,
            &[
                "clone",
                "-b",
                "main",
                remote.to_str().unwrap(),
                writer.to_str().unwrap(),
            ],
        )
        .await
        .unwrap();
        git(&writer, &["config", "user.name", "QA"]).await.unwrap();
        git(&writer, &["config", "user.email", "qa@example.invalid"])
            .await
            .unwrap();
        git(&local, &["config", "remote.origin.prune", "true"])
            .await
            .unwrap();
        git(&local, &["update-ref", "refs/remotes/origin/keep", &base])
            .await
            .unwrap();
        let next = commit(&writer, "remote advance").await;
        git(&writer, &["push"]).await.unwrap();
        assert!(matches!(
            network(
                &local,
                GitNetworkAction::Fetch,
                uuid::Uuid::now_v7(),
                &base,
                "main"
            )
            .await,
            GitResult::Operation { .. }
        ));
        assert_eq!(
            git(&local, &["rev-parse", "HEAD"]).await.unwrap().trim(),
            base
        );
        let GitResult::Workbench { behind, refs, .. } = workbench(&local, 200).await.unwrap()
        else {
            panic!()
        };
        assert_eq!(behind, 1);
        assert!(
            refs.iter()
                .any(|r| r.name == "origin/keep" && r.oid == base)
        );
        assert!(
            refs.iter()
                .any(|r| r.kind == "remote" && r.name == "origin/main")
        );
        std::fs::write(local.join("file"), "dirty\n").unwrap();
        assert!(
            network_inner(&local, GitNetworkAction::Pull, &base, "main")
                .await
                .is_err()
        );
        git(&local, &["restore", "file"]).await.unwrap();
        assert!(
            network_inner(&local, GitNetworkAction::Pull, &base, "main")
                .await
                .is_ok()
        );
        assert_eq!(
            git(&local, &["rev-parse", "HEAD"]).await.unwrap().trim(),
            next
        );
        assert!(
            network_inner(&local, GitNetworkAction::Push, &base, "main")
                .await
                .is_err()
        );
        let local_head = commit(&local, "local advance").await;
        // A repeated operation ID answers with the first outcome without running again, in the
        // language of whoever asks this time.
        use stoa_text::Language;
        let id = uuid::Uuid::now_v7();
        let stale = uuid::Uuid::now_v7();
        for language in [Language::En, Language::Ko, Language::En] {
            assert_eq!(
                stoa_text::scope(
                    language,
                    network(&local, GitNetworkAction::Push, id, &local_head, "main")
                )
                .await,
                GitResult::Operation {
                    message: stoa_text::text_in(language, "daemon.git.pushed", &[])
                }
            );
            assert_eq!(
                stoa_text::scope(
                    language,
                    network(&local, GitNetworkAction::Fetch, stale, &base, "main")
                )
                .await,
                GitResult::Error {
                    message: stoa_text::text_in(language, "daemon.git.headChanged", &[])
                }
            );
        }
        assert_eq!(
            git(&remote, &["rev-parse", "main"]).await.unwrap().trim(),
            local_head
        );
        commit(&writer, "diverged").await;
        git(&writer, &["push"]).await.unwrap_err();
        git(&writer, &["push", "--force"]).await.unwrap();
        assert!(
            network_inner(&local, GitNetworkAction::Pull, &local_head, "main")
                .await
                .is_err()
        );
        assert!(
            network_inner(&local, GitNetworkAction::Push, &local_head, "main")
                .await
                .is_err()
        );
        assert_eq!(
            git(&local, &["rev-parse", "HEAD"]).await.unwrap().trim(),
            local_head
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
