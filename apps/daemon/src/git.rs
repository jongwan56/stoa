mod workbench;
use crate::error::{DaemonError, DaemonResult};
use std::{path::Path, process::Stdio, time::Duration};
use stoa_protocol::{
    GitCommit, GitFile, GitNetworkAction, GitQuery, GitRef, GitResult, GitRevision,
};
use tokio::io::AsyncReadExt;
use workbench::*;

const MAX_OUTPUT: usize = 2 * 1024 * 1024;
static QUERIES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

// Never invoke a shell, pager, external diff driver, or textconv from repository config.
async fn git(path: &Path, args: &[&str]) -> DaemonResult<String> {
    run_git(path, args, Duration::from_secs(8)).await
}

async fn read_output(
    pipe: impl tokio::io::AsyncRead + Unpin,
    limit: usize,
) -> DaemonResult<Vec<u8>> {
    let mut bytes = Vec::new();
    pipe.take((limit + 1) as u64)
        .read_to_end(&mut bytes)
        .await?;
    if bytes.len() > limit {
        return Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemon.git.outputTooLarge"
        )));
    }
    Ok(bytes)
}

pub(crate) async fn run_git(path: &Path, args: &[&str], timeout: Duration) -> DaemonResult<String> {
    let mut command = crate::process::async_command("git");
    command
        .arg("--no-pager")
        .arg("-C")
        .arg(path)
        .args(["-c", "color.ui=false", "-c", "core.quotepath=true"])
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .env("GIT_SSH_COMMAND", "ssh -oBatchMode=yes -oConnectTimeout=15")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // A CLI launched inside a worktree must not inherit Git routing overrides.
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ] {
        command.env_remove(key);
    }
    let mut child = command.spawn()?;
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    tokio::time::timeout(timeout, async {
        // Fail as soon as either pipe fills. Waiting for EOF on the other can block Git.
        let (output, errors) =
            tokio::try_join!(read_output(stdout, MAX_OUTPUT), read_output(stderr, 65536),)?;
        let status = child.wait().await?;
        if !status.success() {
            return Err(DaemonError::configuration(
                String::from_utf8_lossy(&errors).trim().to_owned(),
            ));
        }
        Ok(String::from_utf8_lossy(&output).into_owned())
    })
    .await
    .map_err(|_| DaemonError::said(stoa_protocol::agent_text!("daemon.git.timedOut")))?
}

pub async fn repository(path: &Path) -> DaemonResult<String> {
    Ok(git(path, &["rev-parse", "--show-toplevel"])
        .await?
        .trim_end_matches(['\r', '\n'])
        .to_owned())
}

pub async fn query(path: &Path, query: GitQuery) -> GitResult {
    if let GitQuery::Network {
        action,
        operation_id,
        expected_head,
        expected_branch,
    } = query
    {
        return network(path, action, operation_id, &expected_head, &expected_branch).await;
    }
    let Ok(_permit) = QUERIES.try_acquire() else {
        return GitResult::Error {
            message: stoa_text::text!("daemon.git.busy"),
        };
    };
    match tokio::time::timeout(Duration::from_secs(20), query_inner(path, query)).await {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => GitResult::Error {
            message: error.user_message(),
        },
        Err(_) => GitResult::Error {
            message: stoa_text::text!("daemon.git.timedOut"),
        },
    }
}

async fn query_inner(path: &Path, query: GitQuery) -> DaemonResult<GitResult> {
    repository(path).await?;
    match query {
        GitQuery::Network { .. } => unreachable!("network operations use their own lifecycle"),
        GitQuery::Workbench { limit } => workbench(path, limit).await,
        GitQuery::Files { revision } => Ok(GitResult::Files {
            files: files(path, &revision).await?,
        }),
        GitQuery::FileDiff {
            revision,
            path: file,
        } => file_diff(path, &revision, &file).await,
        GitQuery::History { limit } => {
            let limit = limit.clamp(1, 5000) as usize;
            let count = format!("--max-count={}", limit + 1);
            // NUL field separators preserve tabs and line breaks in subjects/ref names.
            let head_exists = git(path, &["rev-parse", "--verify", "HEAD"]).await.is_ok();
            let mut args = vec![
                "log",
                "--branches",
                "--remotes",
                "--tags",
                "--topo-order",
                &count,
                "--format=%H%x00%P%x00%D%x00%s%x00%an%x00%aI%x00",
            ];
            if head_exists {
                args.push("HEAD");
            }
            args.push("--");
            let log = git(path, &args).await?;
            let mut commits = Vec::new();
            let mut fields = log.split('\0');
            while let Some(oid) = fields.next() {
                let oid = oid.trim_start_matches(['\r', '\n']);
                if oid.is_empty() {
                    break;
                }
                let values: Vec<_> = fields.by_ref().take(5).collect();
                if values.len() != 5 {
                    return Err(DaemonError::said(stoa_protocol::agent_text!(
                        "daemon.git.historyInvalid"
                    )));
                }
                commits.push(GitCommit {
                    oid: oid.into(),
                    parents: values[0].split_whitespace().map(str::to_owned).collect(),
                    refs: values[1].into(),
                    subject: values[2].into(),
                    author: values[3].into(),
                    date: values[4].into(),
                });
            }
            let has_more = commits.len() > limit;
            commits.truncate(limit);
            let branch = git(path, &["symbolic-ref", "--short", "-q", "HEAD"])
                .await
                .unwrap_or_else(|_| "Detached HEAD".into())
                .trim()
                .to_owned();
            let status = git(path, &["status", "--short", "--untracked-files=normal"]).await?;
            Ok(GitResult::History {
                commits,
                branch,
                status,
                has_more,
            })
        }
        GitQuery::Commit { oid } => {
            if !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|c| c.is_ascii_hexdigit()) {
                return Err(DaemonError::said(stoa_protocol::agent_text!(
                    "daemon.git.commitInvalid"
                )));
            }
            let text = git(
                path,
                &[
                    "show",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--format=fuller",
                    "--stat",
                    "--patch",
                    "--diff-merges=first-parent",
                    &oid,
                    "--",
                ],
            )
            .await?;
            Ok(GitResult::Diff { text })
        }
        GitQuery::Changes => {
            let status = git(path, &["status", "--short"]).await?;
            let staged = git(
                path,
                &[
                    "diff",
                    "--cached",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--stat",
                    "--patch",
                    "--",
                ],
            )
            .await?;
            let unstaged = git(
                path,
                &[
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--stat",
                    "--patch",
                    "--",
                ],
            )
            .await?;
            Ok(GitResult::Diff {
                text: format!(
                    "Working tree\n{status}\nStaged\n{staged}\nUnstaged\n{unstaged}\n{}",
                    stoa_text::text!("daemon.git.newFilesListedOnly")
                ),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn history_merge_worktree_diff_and_invalid_repository() {
        let temp = std::env::temp_dir().join(format!("stoa-git-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir(&temp).unwrap();
        let root = temp.as_path();
        git(root, &["init", "-b", "main"]).await.unwrap();
        git(root, &["config", "user.name", "Git QA"]).await.unwrap();
        git(root, &["config", "user.email", "git@example.invalid"])
            .await
            .unwrap();
        assert!(
            matches!(query(root, GitQuery::History { limit: 200 }).await, GitResult::History { commits, .. } if commits.is_empty())
        );
        std::fs::write(root.join("hello.txt"), "hello\n").unwrap();
        git(root, &["add", "."]).await.unwrap();
        git(root, &["commit", "-m", "initial"]).await.unwrap();
        git(root, &["checkout", "-b", "feature"]).await.unwrap();
        git(root, &["commit", "--allow-empty", "-m", "feature"])
            .await
            .unwrap();
        git(root, &["checkout", "main"]).await.unwrap();
        git(root, &["commit", "--allow-empty", "-m", "main"])
            .await
            .unwrap();
        git(root, &["merge", "--no-ff", "feature", "-m", "merge"])
            .await
            .unwrap();
        let GitResult::History {
            commits, has_more, ..
        } = query(root, GitQuery::History { limit: 2 }).await
        else {
            panic!("history");
        };
        assert!(has_more);
        assert_eq!(commits[0].parents.len(), 2);
        assert!(
            matches!(query(root, GitQuery::Commit { oid: commits[0].oid.clone() }).await, GitResult::Diff { text } if text.contains("merge"))
        );
        std::fs::write(root.join("hello.txt"), "changed\n").unwrap();
        assert!(
            matches!(query(root, GitQuery::Changes).await, GitResult::Diff { text } if text.contains("+changed"))
        );
        let worktree = root.join("linked");
        git(
            root,
            &[
                "worktree",
                "add",
                "-b",
                "linked",
                worktree.to_str().unwrap(),
            ],
        )
        .await
        .unwrap();
        assert_eq!(
            repository(&worktree).await.unwrap(),
            worktree.canonicalize().unwrap().to_string_lossy()
        );
        assert!(matches!(
            query(
                root,
                GitQuery::Commit {
                    oid: "--output=/tmp/unsafe".into()
                }
            )
            .await,
            GitResult::Error { .. }
        ));
        let outside = root.join("outside");
        std::fs::create_dir(&outside).unwrap();
        // This is still inside the repository; an absent directory must fail.
        assert!(repository(&root.join("missing")).await.is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
