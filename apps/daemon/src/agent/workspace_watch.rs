//! File subscriptions owned by the work Pane's attachment.
use super::directory_search::{absolute, blocking, home};
use super::workspace_files::{absent, expand_home, resolve, sniff, timestamp};
use super::*;
use notify::{RecursiveMode, Watcher};
use serde::Deserialize;
use std::sync::{
    LazyLock, Weak,
    atomic::{AtomicBool, Ordering},
};
use tokio::{
    sync::{broadcast, oneshot},
    task::AbortHandle,
};

type WatchKey = (PaneId, Uuid, String);
pub(super) type Watches = HashMap<WatchKey, LiveWatch>;

pub(super) struct LiveWatch(AbortHandle);

impl Drop for LiveWatch {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Subscription {
    cwd: String,
    path: String,
    request_id: String,
    subscription_id: Option<String>,
}

pub(super) fn handles(request: &Value) -> bool {
    matches!(
        request["type"].as_str(),
        Some("fs.file.subscribe.request" | "fs.file.unsubscribe.request")
    )
}

impl AgentManager {
    pub(super) async fn work_file_subscription(
        self: &Arc<Self>,
        pane: PaneId,
        attachment: Uuid,
        request: &Value,
        start: &mut Option<oneshot::Sender<()>>,
    ) -> DaemonResult<Value> {
        if request["type"] == "fs.file.unsubscribe.request" {
            let id = required_string(request, "subscriptionId")?;
            let request_id = required_string(request, "requestId")?;
            self.work_file_watches
                .lock()
                .await
                .remove(&(pane, attachment, id.into()));
            return Ok(
                json!({"messages":[{"type":"fs.file.unsubscribe.response","payload":{
                    "subscriptionId":id,"requestId":request_id,
                }}]}),
            );
        }
        let request: Subscription = serde_json::from_value(request.clone()).map_err(|error| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.files.watchRequestInvalid",
                error = error
            ))
        })?;
        let id = request
            .subscription_id
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let initial = file_version(&request.cwd, &request.path).await;
        let response = json!({"messages":[{"type":"fs.file.subscribe.response","payload":{
            "subscriptionId":id,"requestId":request.request_id,"initial":initial.value,
        }}]});
        let key = (pane, attachment, id.clone());
        let Some(target) = initial.target else {
            self.work_file_watches.lock().await.remove(&key);
            return Ok(response);
        };
        let scope = (pane, attachment);
        let attachments = self.work_attachments.lock().await;
        if !attachments.contains_key(&scope) {
            return Err(DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.files.paneDetached"
            )));
        }
        let (ready, wait_for_result) = oneshot::channel();
        let manager = Arc::downgrade(self);
        let task = tokio::spawn(async move {
            if wait_for_result.await.is_err() {
                return;
            }
            observe(
                &request.cwd,
                &request.path,
                target,
                initial.value,
                |version| {
                    let Some(manager) = manager.upgrade() else {
                        return false;
                    };
                    manager.emit(AgentDaemonMessage::Provider {
                    pane_id: pane,
                    stream_epoch: attachment,
                    runtime_sequence: 0,
                    envelope: json!({"attachmentId":attachment,"workspaceMessage":{
                        "type":"fs.file.update","payload":{"subscriptionId":id,"version":version},
                    }}),
                });
                    true
                },
            )
            .await;
        });
        self.work_file_watches
            .lock()
            .await
            .insert(key, LiveWatch(task.abort_handle()));
        *start = Some(ready);
        Ok(response)
    }

    pub(super) async fn release_work_file_watches(&self, pane: PaneId, attachment: Option<Uuid>) {
        self.work_file_watches
            .lock()
            .await
            .retain(|(owner, subscriber, _), _| {
                *owner != pane || attachment.is_some_and(|attachment| attachment != *subscriber)
            });
    }
}

fn required_string<'a>(request: &'a Value, field: &str) -> DaemonResult<&'a str> {
    request[field].as_str().ok_or_else(|| {
        DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.files.watchFieldMissing",
            field = field
        ))
    })
}

struct FileVersion {
    value: Value,
    target: Option<PathBuf>,
}

async fn file_version(cwd: &str, path: &str) -> FileVersion {
    let result = async {
        let scoped = resolve(cwd.trim(), path).await?;
        let file = crate::file_download::open(&scoped.physical).await?;
        let metadata = file.metadata().await?;
        if !metadata.is_file() {
            return Ok::<_, DaemonError>(FileVersion {
                value: json!({"status":"error","cwd":scoped.cwd,"path":path,
                    "error":"Requested path is not a file","errorText":{"kind":"files.notAFile"}}),
                target: None,
            });
        }
        let (kind, mime) = sniff(file, &scoped.physical).await?;
        let modified = timestamp(metadata.modified()?);
        let revision = super::workspace_files::revision(&metadata);
        Ok(FileVersion {
            value: json!({"status":"ready","cwd":scoped.cwd,"path":scoped.relative,
                "modifiedAt":modified,"size":metadata.len(),"revision":revision,
                "kind":kind,"mimeType":mime}),
            target: Some(scoped.physical),
        })
    }
    .await;
    let error = match result {
        Ok(result) => return result,
        Err(error) => error,
    };
    let home = home().await;
    let root = absolute(&expand_home(cwd.trim(), &home)).unwrap_or_else(|_| PathBuf::from(cwd));
    if error.io().is_some_and(absent) {
        let requested = root.join(expand_home(path.trim(), &home));
        let target = match absolute(&requested) {
            Ok(requested) if requested.starts_with(&root) => {
                missing_target(cwd.trim(), &root, &requested).await
            }
            _ => None,
        };
        FileVersion {
            value: json!({"status":"missing","cwd":root,"path":path}),
            target,
        }
    } else {
        FileVersion {
            value: json!({"status":"error","cwd":root,"path":path,"error":error.user_message()}),
            target: None,
        }
    }
}

async fn missing_target(cwd: &str, root: &Path, requested: &Path) -> Option<PathBuf> {
    for parent in requested
        .ancestors()
        .skip(1)
        .take_while(|parent| parent.starts_with(root))
    {
        match resolve(cwd, &parent.to_string_lossy()).await {
            Ok(scoped) => return Some(scoped.physical.join(requested.strip_prefix(parent).ok()?)),
            Err(error) if error.io().is_some_and(absent) => continue,
            Err(_) => return None,
        }
    }
    None
}

async fn observe(
    cwd: &str,
    path: &str,
    target: PathBuf,
    mut previous: Value,
    mut emit: impl FnMut(Value) -> bool,
) {
    let Some(parent) = target.parent() else {
        return;
    };
    let Some(filename) = target.file_name().map(std::ffi::OsStr::to_owned) else {
        return;
    };
    let parent = parent.to_owned();
    let mut observer = blocking(move || shared_directory(parent))
        .await
        .ok()
        .flatten()
        .map(|watcher| {
            let changes = watcher.signal.subscribe();
            (watcher, changes)
        });

    loop {
        let version = file_version(cwd, path).await.value;
        if version != previous {
            if !emit(version.clone()) {
                break;
            }
            previous = version;
        }
        if let Some((watcher, changes)) = &mut observer {
            if !watcher.failed.load(Ordering::Acquire) {
                let signalled = loop {
                    match changes.recv().await {
                        Ok(paths)
                            if !paths.is_empty()
                                && !paths
                                    .iter()
                                    .any(|path| path.file_name() == Some(&filename)) =>
                        {
                            continue;
                        }
                        Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => break true,
                        Err(broadcast::error::RecvError::Closed) => break false,
                    }
                };
                if signalled {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            }
            observer = None;
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

struct DirectoryWatch {
    _watcher: std::sync::Mutex<notify::RecommendedWatcher>,
    signal: broadcast::Sender<Vec<PathBuf>>,
    failed: Arc<AtomicBool>,
}

fn shared_directory(path: PathBuf) -> Option<Arc<DirectoryWatch>> {
    type Directories = HashMap<PathBuf, Weak<DirectoryWatch>>;
    static DIRECTORIES: LazyLock<std::sync::Mutex<Directories>> =
        LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));
    if let Some(watcher) = DIRECTORIES
        .lock()
        .unwrap()
        .get(&path)
        .and_then(Weak::upgrade)
        .filter(|watcher| !watcher.failed.load(Ordering::Acquire))
    {
        return Some(watcher);
    }

    let (signal, _) = broadcast::channel(64);
    let output = signal.clone();
    let failed = Arc::new(AtomicBool::new(false));
    let failure = Arc::clone(&failed);
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let paths = match result {
            Ok(event) => event.paths,
            Err(_) => {
                failure.store(true, Ordering::Release);
                Vec::new()
            }
        };
        let _ = output.send(paths);
    })
    .ok()?;
    watcher.watch(&path, RecursiveMode::NonRecursive).ok()?;
    let mut directories = DIRECTORIES.lock().unwrap();
    if let Some(watcher) = directories
        .get(&path)
        .and_then(Weak::upgrade)
        .filter(|watcher| !watcher.failed.load(Ordering::Acquire))
    {
        return Some(watcher);
    }
    directories.retain(|_, watcher| watcher.strong_count() > 0);
    let watcher = Arc::new(DirectoryWatch {
        _watcher: std::sync::Mutex::new(watcher),
        signal,
        failed,
    });
    directories.insert(path, Arc::downgrade(&watcher));
    Some(watcher)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn file_watch_observes_atomic_replacement_and_releases_the_attachment() {
        let manager = super::super::tests::test_manager().await;
        let cwd = std::env::temp_dir().join(format!("stoa-file-watch-{}", Uuid::now_v7()));
        fs::create_dir_all(&cwd).await.unwrap();
        fs::write(cwd.join("document"), "old").await.unwrap();
        let pane = PaneId::new();
        let attachment = Uuid::new_v4();
        manager.work_attachments.lock().await.insert(
            (pane, attachment),
            stoa_domain::PaneContent::Work {
                source_pane_id: pane,
                cwd: cwd.to_string_lossy().into(),
                provider: "codex".into(),
                target: json!({"kind":"file","path":"document"}),
            },
        );
        let mut changes = manager.subscribe();
        let mut start = None;
        let initial = manager
            .work_file_subscription(
                pane,
                attachment,
                &json!({
                    "type":"fs.file.subscribe.request","cwd":cwd,"path":"document",
                    "requestId":"open","subscriptionId":"document-watch",
                }),
                &mut start,
            )
            .await
            .unwrap();
        assert_eq!(initial["messages"][0]["payload"]["initial"]["size"], 3);
        start.unwrap().send(()).unwrap();
        fs::write(cwd.join("temporary"), "new content")
            .await
            .unwrap();
        fs::rename(cwd.join("temporary"), cwd.join("document"))
            .await
            .unwrap();
        let update = tokio::time::timeout(Duration::from_secs(8), changes.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(update, AgentDaemonMessage::Provider {pane_id,envelope,..}
            if pane_id == pane && envelope["attachmentId"] == json!(attachment)
                && envelope["workspaceMessage"]["payload"]["subscriptionId"] == "document-watch"
                && envelope["workspaceMessage"]["payload"]["version"]["size"] == 11)
        );
        fs::write(cwd.join("document"), "last content")
            .await
            .unwrap();
        let update = tokio::time::timeout(Duration::from_secs(8), changes.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(update, AgentDaemonMessage::Provider {envelope,..}
            if envelope["workspaceMessage"]["payload"]["version"]["size"] == 12));
        manager
            .release_work_file_watches(pane, Some(attachment))
            .await;
        assert!(manager.work_file_watches.lock().await.is_empty());
        fs::remove_dir_all(cwd).await.unwrap();
    }
}
