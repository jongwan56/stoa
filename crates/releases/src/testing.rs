//! An in-memory GitHub for tests of the collector and of the tools built on it.

use crate::{GitHub, read_json};
use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, path::Path, sync::Mutex};

/// Repositories with their releases and release files.
#[derive(Default)]
pub struct Releases {
    /// Each repository's releases, by name; `None` fails its lookup, as does a repository missing
    /// here.
    pub repositories: Mutex<BTreeMap<String, Option<Vec<Value>>>>,
    /// Each release file's content, by `<repository>/<name>`.
    pub assets: Mutex<BTreeMap<String, Vec<u8>>>,
    /// The name of every file downloaded, in order.
    pub downloads: Mutex<Vec<String>>,
    /// The repository of every file downloaded, in order.
    pub downloaded_from: Mutex<Vec<String>>,
    /// Names GitHub redirects to another repository, which they answer as.
    pub renamed: Mutex<BTreeMap<String, String>>,
    /// The version `android.json` named while each APK was being fetched.
    pub android_during_download: Mutex<Vec<Value>>,
}
impl Releases {
    pub fn new() -> Self {
        Self::default()
    }
    /// Gives `repository` this list of releases, or with `None` makes its lookup fail.
    pub fn set(&self, repository: &str, releases: Option<Vec<Value>>) {
        self.repositories
            .lock()
            .unwrap()
            .insert(repository.into(), releases);
    }
    /// Publishes `files` under `tag` in `repository`, marked as a GitHub prerelease or not, each
    /// with a `.sha256` of its third element (of itself if `None`).
    pub fn publish(
        &self,
        repository: &str,
        tag: &str,
        prerelease: bool,
        files: &[(&str, &str, Option<&str>)],
    ) {
        use sha2::Digest;
        let mut assets = self.assets.lock().unwrap();
        let mut names = vec![];
        for (name, content, checksum_of) in files {
            let digest = sha2::Sha256::digest(checksum_of.unwrap_or(content).as_bytes());
            let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
            assets.insert(format!("{repository}/{name}"), content.as_bytes().to_vec());
            assets.insert(
                format!("{repository}/{name}.sha256"),
                format!("{hex}  {name}\n").into_bytes(),
            );
            names.push(json!({"name": name}));
            names.push(json!({"name": format!("{name}.sha256")}));
        }
        let release = json!({"tag_name":tag,"draft":false,"prerelease":prerelease,"assets":names});
        let mut repositories = self.repositories.lock().unwrap();
        let releases = repositories.entry(repository.into()).or_insert(None);
        releases.get_or_insert_with(Vec::new).push(release);
    }
    /// Adds one file, without a checksum, to the published release `tag` of `repository`.
    pub fn attach(&self, repository: &str, tag: &str, name: &str, content: &str) {
        self.assets
            .lock()
            .unwrap()
            .insert(format!("{repository}/{name}"), content.as_bytes().to_vec());
        let mut repositories = self.repositories.lock().unwrap();
        let release = repositories
            .get_mut(repository)
            .and_then(Option::as_mut)
            .and_then(|releases| {
                releases
                    .iter_mut()
                    .find(|release| release["tag_name"] == tag)
            })
            .unwrap();
        release["assets"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "name": name }));
    }
}
#[async_trait]
impl GitHub for Releases {
    async fn full_name(&self, repository: &str) -> Result<String> {
        let renamed = self.renamed.lock().unwrap();
        Ok(renamed
            .get(repository)
            .map_or(repository, String::as_str)
            .to_owned())
    }
    async fn releases(&self, repository: &str) -> Result<Vec<Value>> {
        match self.repositories.lock().unwrap().get(repository) {
            Some(Some(releases)) => Ok(releases.clone()),
            _ => bail!("lookup failed"),
        }
    }
    async fn download(
        &self,
        repository: &str,
        release: &Value,
        name: &str,
        destination: &Path,
    ) -> Result<()> {
        let tag = &release["tag_name"];
        let published = self
            .repositories
            .lock()
            .unwrap()
            .get(repository)
            .cloned()
            .flatten()
            .unwrap_or_default();
        let listed = published
            .iter()
            .find(|release| release["tag_name"] == *tag)
            .with_context(|| format!("{repository} has no {tag}"))?;
        if !listed["assets"]
            .as_array()
            .is_some_and(|assets| assets.iter().any(|asset| asset["name"] == name))
        {
            bail!("{repository} {tag} has no {name}");
        }
        let content = self.assets.lock().unwrap()[&format!("{repository}/{name}")].clone();
        fs::write(destination, content)?;
        self.downloads.lock().unwrap().push(name.into());
        self.downloaded_from.lock().unwrap().push(repository.into());
        if name.ends_with(".apk") {
            // `<directory>/downloads/.staging/<name>`
            let metadata = destination.ancestors().nth(3).unwrap().join("android.json");
            let named = read_json::<Value>(&metadata).map_or(Value::Null, |v| v["version"].clone());
            self.android_during_download.lock().unwrap().push(named);
        }
        Ok(())
    }
}
