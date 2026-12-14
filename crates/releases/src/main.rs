use anyhow::{Context, Result, ensure};
use clap::{Parser, Subcommand};
use std::{path::PathBuf, time::Duration};
use stoa_releases::{Client, ReleaseSource, check_sources, sync};

#[derive(Parser)]
#[command(
    version,
    about = "Keeps a distribution's release downloads and version metadata for its service Server"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Collect the newest published releases into the directory the Server mounts as
    /// STOA_RELEASE_METADATA_DIR. Reads GITHUB_TOKEN, if set, to authenticate to GitHub.
    Sync {
        /// The GitHub repository, `owner/name`, whose published releases are offered. Repeat it
        /// to offer the highest version any of them publishes; of equal versions the first wins.
        #[arg(long, required = true)]
        repository: Vec<String>,
        /// The directory to keep the downloads and metadata in.
        #[arg(long)]
        output_dir: PathBuf,
        /// Run again this long after each run ends, such as `2m`, instead of once. A failed run
        /// is logged and the next one runs on time.
        #[arg(long, value_parser = interval)]
        every: Option<Duration>,
    },
}

/// `<number>s`, `<number>m` or `<number>h`, at least a minute, so anonymous reads stay within
/// GitHub's rate limit.
fn interval(value: &str) -> Result<Duration> {
    let (number, unit) = value.split_at(value.len().saturating_sub(1));
    let number: u64 = number
        .parse()
        .with_context(|| format!("{value:?} is not a number followed by s, m or h"))?;
    let seconds = match unit {
        "s" => Some(number),
        "m" => number.checked_mul(60),
        "h" => number.checked_mul(3600),
        _ => anyhow::bail!("{value:?} is not a number followed by s, m or h"),
    }
    .context("too long")?;
    ensure!(seconds >= 60, "run at most once a minute");
    Ok(Duration::from_secs(seconds))
}

#[tokio::main]
async fn main() -> Result<()> {
    let Command::Sync {
        repository,
        output_dir,
        every,
    } = Cli::parse().command;
    let sources = repository
        .into_iter()
        .map(ReleaseSource::stable)
        .collect::<Vec<_>>();
    check_sources(&sources)?;
    // Compose passes an unset variable as empty.
    let token = std::env::var("GITHUB_TOKEN")
        .ok()
        .filter(|token| !token.is_empty());
    let github = Client::new(token)?;
    let Some(every) = every else {
        return sync(&github, &sources, &output_dir).await;
    };
    loop {
        if let Err(error) = sync(&github, &sources, &output_dir).await {
            eprintln!("{error:#}");
        }
        tokio::time::sleep(every).await;
    }
}

#[cfg(test)]
mod tests {
    use super::interval;
    use std::time::Duration;

    #[test]
    fn an_interval_is_a_number_of_seconds_minutes_or_hours_of_at_least_a_minute() {
        assert_eq!(interval("90s").unwrap(), Duration::from_secs(90));
        assert_eq!(interval("2m").unwrap(), Duration::from_secs(120));
        assert_eq!(interval("1h").unwrap(), Duration::from_secs(3600));
        for refused in ["30s", "0m", "2", "m", "", "2d", "-1m", "1.5m"] {
            assert!(interval(refused).is_err(), "{refused}");
        }
    }
}
