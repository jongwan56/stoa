//! Bounded background reads of the native agent session files.
use std::{
    fs::File,
    io::{self, BufRead, BufReader, Read},
    path::Path,
    time::{Duration, Instant},
};

const LINE_LIMIT: u64 = 128 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(15);
static READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

pub(crate) async fn read<T: Send + 'static>(
    load: impl FnOnce(Instant) -> Option<T> + Send + 'static,
) -> Option<T> {
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    let permit = tokio::time::timeout_at(deadline, READS.acquire())
        .await
        .ok()?
        .ok()?;
    tokio::time::timeout_at(
        deadline,
        stoa_text::spawn_blocking(move || {
            let _permit = permit;
            load(deadline.into_std())
        }),
    )
    .await
    .ok()?
    .ok()?
}

pub(crate) fn scan<T>(
    file: &Path,
    stop: Instant,
    record: impl FnMut(&str) -> Option<T>,
) -> Option<T> {
    scan_result(file, stop, record).ok().flatten()
}

pub(crate) fn scan_result<T>(
    file: &Path,
    stop: Instant,
    mut record: impl FnMut(&str) -> Option<T>,
) -> io::Result<Option<T>> {
    let mut file = BufReader::new(File::open(file)?);
    let mut line = Vec::new();
    while Instant::now() < stop {
        line.clear();
        if file
            .by_ref()
            .take(LINE_LIMIT + 1)
            .read_until(b'\n', &mut line)?
            == 0
        {
            break;
        }
        if (line.len() as u64) > LINE_LIMIT {
            if line.last() != Some(&b'\n') {
                file.skip_until(b'\n')?;
            }
            continue;
        }
        if let Ok(text) = std::str::from_utf8(&line)
            && let Some(found) = record(text)
        {
            return Ok(Some(found));
        }
    }
    Ok(None)
}
