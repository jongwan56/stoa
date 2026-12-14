//! What the collector reads from GitHub, and the client that reads it over the REST API.

use anyhow::{Context, Result, bail, ensure};
use async_trait::async_trait;
use serde_json::Value;
use std::{path::Path, time::Duration};
use tokio::io::AsyncWriteExt;

/// The GitHub reads the collector makes.
#[async_trait]
pub trait GitHub: Send + Sync {
    /// The name `repository` answers as (`full_name`). GitHub answers a renamed repository's old
    /// name with the repository it now names.
    async fn full_name(&self, repository: &str) -> Result<String>;
    /// Every release of `repository`, drafts included where the reader may see them.
    async fn releases(&self, repository: &str) -> Result<Vec<Value>>;
    /// Writes the asset `name` of `release`, one of `repository`'s [`releases`](Self::releases), to
    /// the new file `destination`.
    async fn download(
        &self,
        repository: &str,
        release: &Value,
        name: &str,
        destination: &Path,
    ) -> Result<()>;
}

const API: &str = "https://api.github.com";
/// The limit of each API request.
const API_TIMEOUT: Duration = Duration::from_secs(45);
/// The limit of each asset download.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(600);
/// The largest asset the collector downloads; a release file is tens of megabytes.
const MAX_ASSET_BYTES: u64 = 1 << 30;
/// Releases per page, GitHub's maximum, and the most pages read.
const PER_PAGE: usize = 100;
const MAX_PAGES: usize = 100;

/// Reads GitHub's REST API over HTTPS. Without a token it reads public repositories anonymously
/// and downloads assets from their public download URLs, which the API's rate limit does not
/// count; with a token it reads every repository the token may and downloads through the API.
pub struct Client {
    http: reqwest::Client,
    token: Option<String>,
}
impl Client {
    pub fn new(token: Option<String>) -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent("stoa-releases")
            .connect_timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self { http, token })
    }
    fn get(&self, url: &str, accept: &str, timeout: Duration) -> reqwest::RequestBuilder {
        let request = self
            .http
            .get(url)
            .header("Accept", accept)
            .header("X-GitHub-Api-Version", "2022-11-28")
            .timeout(timeout);
        match &self.token {
            Some(token) => request.bearer_auth(token),
            None => request,
        }
    }
    async fn api(&self, path: &str) -> Result<Value> {
        let response = self
            .get(
                &format!("{API}/{path}"),
                "application/vnd.github+json",
                API_TIMEOUT,
            )
            .send()
            .await
            .with_context(|| format!("GET {path}"))?;
        let status = response.status();
        ensure!(status.is_success(), "GET {path}: {status}");
        response
            .json()
            .await
            .with_context(|| format!("GET {path}: not JSON"))
    }
}
#[async_trait]
impl GitHub for Client {
    async fn full_name(&self, repository: &str) -> Result<String> {
        let answer = self.api(&format!("repos/{repository}")).await?;
        Ok(answer["full_name"]
            .as_str()
            .context("the repository has no full_name")?
            .to_owned())
    }
    async fn releases(&self, repository: &str) -> Result<Vec<Value>> {
        let mut releases = vec![];
        for page in 1..=MAX_PAGES {
            let answer = self
                .api(&format!(
                    "repos/{repository}/releases?per_page={PER_PAGE}&page={page}"
                ))
                .await?;
            let Value::Array(listed) = answer else {
                bail!("the release list is not a list");
            };
            let last = listed.len() < PER_PAGE;
            releases.extend(listed);
            if last {
                return Ok(releases);
            }
        }
        bail!("more than {} releases", MAX_PAGES * PER_PAGE)
    }
    async fn download(
        &self,
        repository: &str,
        release: &Value,
        name: &str,
        destination: &Path,
    ) -> Result<()> {
        let asset = release["assets"]
            .as_array()
            .and_then(|assets| assets.iter().find(|asset| asset["name"] == name))
            .with_context(|| format!("{repository} has no {name} in its release"))?;
        let size = asset["size"].as_u64().context("the asset has no size")?;
        ensure!(size <= MAX_ASSET_BYTES, "{name} is {size} bytes, too large");
        // The API answers with a redirect to the file, which drops the token on the way.
        let (url, accept) = match &self.token {
            Some(_) => (&asset["url"], "application/octet-stream"),
            None => (&asset["browser_download_url"], "*/*"),
        };
        let url = url.as_str().context("the asset has no download URL")?;
        ensure!(url.starts_with("https://"), "{name}: not an HTTPS URL");
        let mut response = self
            .get(url, accept, DOWNLOAD_TIMEOUT)
            .send()
            .await
            .with_context(|| format!("download {name}"))?;
        let status = response.status();
        ensure!(status.is_success(), "download {name}: {status}");
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(destination)
            .await?;
        let mut written = 0u64;
        while let Some(chunk) = response
            .chunk()
            .await
            .with_context(|| format!("download {name}"))?
        {
            written += chunk.len() as u64;
            ensure!(written <= size, "{name} is longer than its release says");
            file.write_all(&chunk).await?;
        }
        ensure!(written == size, "{name} is shorter than its release says");
        file.sync_all().await?;
        Ok(())
    }
}
