//! Inspect a Pane's Git checkout for the existing Web response.
use crate::{error::DaemonResult, git};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

const LIMIT: Duration = Duration::from_secs(8);

pub(super) async fn protocol(request: &Value) -> DaemonResult<Value> {
    let cwd = request["cwd"].as_str().unwrap_or_default();
    let mut payload = json!({"cwd":cwd,"requestId":request["requestId"],"error":null,"isGit":false,
        "repoRoot":null,"mainRepoRoot":null,"currentBranch":null,"isDirty":null,"baseRef":null,
        "baseRefExact":null,"comparisonBaseRef":null,"aheadBehind":null,"upstreamRef":null,
        "aheadOfOrigin":null,"behindOfOrigin":null,"hasRemote":false,"remoteUrl":null,
    });
    if let Some(path) = resolve(cwd)
        && let Ok(root) = git::repository(&path).await
    {
        match checkout(Path::new(&root)).await {
            Ok(facts) => payload
                .as_object_mut()
                .expect("checkout payload")
                .extend(facts),
            Err(error) => payload["error"] = json!(error.user_message()),
        }
    }
    Ok(json!({"messages":[{"type":"checkout_status_response","payload":payload}]}))
}

fn resolve(cwd: &str) -> Option<PathBuf> {
    if cwd == "~" || cwd.starts_with("~/") {
        let home = directories::BaseDirs::new()?;
        return Some(
            home.home_dir()
                .join(cwd.strip_prefix("~/").unwrap_or_default()),
        );
    }
    let path = Path::new(cwd);
    path.is_absolute().then(|| path.to_owned())
}

async fn read(cwd: &Path, args: &[&str]) -> Option<String> {
    git::run_git(cwd, args, LIMIT)
        .await
        .ok()
        .map(|output| output.trim().to_owned())
        .filter(|output| !output.is_empty())
}

async fn checkout(root: &Path) -> DaemonResult<serde_json::Map<String, Value>> {
    let (head, remote, refs, status, git_dir, common_dir) = tokio::join!(
        read(root, &["symbolic-ref", "--quiet", "--short", "HEAD"]),
        read(root, &["config", "--get", "remote.origin.url"]),
        read(
            root,
            &[
                "for-each-ref",
                "--format=%(refname)%00%(symref)",
                "refs/heads",
                "refs/remotes"
            ]
        ),
        git::run_git(root, &["status", "--porcelain"], LIMIT),
        read(root, &["rev-parse", "--absolute-git-dir"]),
        read(
            root,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"]
        ),
    );
    let dirty = !status?.trim().is_empty();
    let refs = refs.as_deref().unwrap_or_default();
    let refs = refs
        .lines()
        .filter_map(|line| line.split_once('\0'))
        .collect::<std::collections::HashMap<_, _>>();
    let registered = if git_dir != common_dir {
        read(root, &["worktree", "list", "--porcelain", "-z"])
            .await
            .unwrap_or_default()
    } else {
        String::new()
    };
    let worktree_paths = registered
        .split('\0')
        .filter_map(|line| line.strip_prefix("worktree "))
        .collect::<Vec<_>>();
    let standard = base_ref(&refs);
    let exact = standard.as_deref();
    let comparison = exact.and_then(|base| compare_ref(base, &refs));
    let compare_history = match (comparison.as_deref(), head.as_deref(), exact) {
        (Some(base), Some(branch), Some(exact))
            if exact.starts_with("refs/") || branch_name(exact) != branch =>
        {
            counts(root, base, "HEAD").await
        }
        _ => None,
    };
    let upstream = if head.is_some() {
        read(root, &["rev-parse", "--symbolic-full-name", "@{upstream}"]).await
    } else {
        None
    };
    let tracking = if let Some(upstream) = upstream.as_deref() {
        counts(root, upstream, "HEAD").await
    } else {
        None
    };
    let main = common_dir
        .as_deref()
        .and_then(|dir| {
            let path = Path::new(dir);
            if path.file_name().is_some_and(|name| name == ".git") {
                path.parent().map(Path::to_owned)
            } else {
                worktree_paths.first().map(PathBuf::from)
            }
        })
        .filter(|candidate| candidate != root);
    let fields = json!({
        "isGit":true,"repoRoot":root,"mainRepoRoot":main,
        "currentBranch":head,"isDirty":dirty,"baseRef":exact.map(branch_name),"baseRefExact":exact,
        "comparisonBaseRef":comparison,"aheadBehind":compare_history.map(|(ahead,behind)|json!({"ahead":ahead,"behind":behind})),
        "upstreamRef":upstream.filter(|_|tracking.is_some()),"aheadOfOrigin":tracking.map(|(ahead,_)|ahead),
        "behindOfOrigin":tracking.map(|(_,behind)|behind),"hasRemote":remote.is_some(),"remoteUrl":remote,
    });
    Ok(fields.as_object().expect("checkout fields").clone())
}

fn base_ref(refs: &std::collections::HashMap<&str, &str>) -> Option<String> {
    if let Some(target) = refs.get("refs/remotes/origin/HEAD")
        && let Some(remote) = target.strip_prefix("refs/remotes/")
    {
        let local = remote.strip_prefix("origin/").unwrap_or(remote);
        if refs.contains_key(format!("refs/heads/{local}").as_str()) {
            return Some(local.into());
        }
        if refs.contains_key(target) {
            return Some(remote.into());
        }
    }
    ["main", "master"]
        .into_iter()
        .find(|name| refs.contains_key(format!("refs/heads/{name}").as_str()))
        .map(str::to_owned)
}

fn branch_name(reference: &str) -> &str {
    reference
        .strip_prefix("refs/heads/")
        .or_else(|| {
            reference
                .strip_prefix("refs/remotes/")
                .and_then(|upstream| upstream.split_once('/').map(|(_, name)| name))
        })
        .or_else(|| reference.strip_prefix("origin/"))
        .unwrap_or(reference)
}

fn compare_ref(base: &str, refs: &std::collections::HashMap<&str, &str>) -> Option<String> {
    if base.starts_with("refs/") {
        return refs.contains_key(base).then(|| base.into());
    }
    let name = branch_name(base);
    [
        format!("refs/remotes/origin/{name}"),
        format!("refs/heads/{name}"),
    ]
    .into_iter()
    .find(|reference| refs.contains_key(reference.as_str()))
}

async fn counts(root: &Path, base: &str, head: &str) -> Option<(u64, u64)> {
    let range = format!("{base}...{head}");
    let reply = read(root, &["rev-list", "--left-right", "--count", &range, "--"]).await?;
    let (behind, ahead) = reply.split_once(char::is_whitespace)?;
    Some((ahead.trim().parse().ok()?, behind.parse().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn a_linked_worktree_reports_its_primary_repository_and_exact_base() {
        let path = std::env::temp_dir().join(format!("stoa-checkout-{}", uuid::Uuid::new_v4()));
        let root = path.join("repository");
        let worktree = path.join("worktree");
        tokio::fs::create_dir_all(&root).await.unwrap();
        let request =
            |cwd: &Path| json!({"type":"checkout_status_request","requestId":"checkout","cwd":cwd});
        let response = protocol(&request(&root)).await.unwrap();
        assert_eq!(response["messages"][0]["payload"]["isGit"], false);
        git::run_git(&root, &["init", "--initial-branch=main"], LIMIT)
            .await
            .unwrap();
        git::run_git(
            &root,
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.test",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--allow-empty",
                "-m",
                "Base",
            ],
            LIMIT,
        )
        .await
        .unwrap();
        git::run_git(
            &root,
            &[
                "worktree",
                "add",
                "-b",
                "feature",
                worktree.to_str().unwrap(),
            ],
            LIMIT,
        )
        .await
        .unwrap();
        tokio::fs::write(worktree.join("notes.txt"), b"dirty")
            .await
            .unwrap();
        let payload =
            protocol(&request(&worktree)).await.unwrap()["messages"][0]["payload"].clone();
        assert_eq!(payload["requestId"], "checkout");
        assert_eq!(payload["currentBranch"], "feature");
        assert_eq!(payload["comparisonBaseRef"], "refs/heads/main");
        assert_eq!(payload["aheadBehind"], json!({"ahead":0,"behind":0}));
        assert_eq!(payload["isDirty"], true);
        assert_eq!(
            Path::new(payload["mainRepoRoot"].as_str().unwrap()).file_name(),
            root.file_name()
        );
        tokio::fs::remove_dir_all(path).await.unwrap();
    }
}
