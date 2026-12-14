use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub const LOG_BYTES: u64 = 2 * 1024 * 1024;
pub const DUMP_BYTES: u64 = 32 * 1024 * 1024;
pub const SESSION_DUMP_BYTES: u64 = 96 * 1024 * 1024;

pub fn timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub struct Recorder {
    path: PathBuf,
    file: File,
    bytes: u64,
    limit: u64,
}

impl Recorder {
    pub fn new(path: PathBuf) -> io::Result<Self> {
        Self::with_limit(path, LOG_BYTES)
    }

    fn with_limit(path: PathBuf, limit: u64) -> io::Result<Self> {
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let bytes = file.metadata()?.len();
        Ok(Self {
            path,
            file,
            bytes,
            limit,
        })
    }

    pub fn record(&mut self, name: &str, data: Value) -> io::Result<()> {
        let mut line = serde_json::to_vec(
            &json!({"timestampMs": timestamp_ms(), "event": name, "data": data}),
        )?;
        line.push(b'\n');
        if self.bytes + line.len() as u64 > self.limit {
            // Copy/truncate keeps the open file valid on Windows. One writer owns each log.
            let previous = self.path.with_extension("previous.jsonl");
            self.file.flush()?;
            fs::copy(&self.path, previous)?;
            // An append-only Windows handle lacks FILE_WRITE_DATA, so set_len fails with
            // access denied. Open a fresh truncating writer; there is exactly one writer.
            self.file = OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&self.path)?;
            self.bytes = 0;
        }
        self.file.write_all(&line)?;
        self.file.flush()?;
        self.bytes += line.len() as u64;
        Ok(())
    }
}

pub fn directory_bytes(path: &Path) -> u64 {
    fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| {
            entry
                .metadata()
                .ok()
                .filter(|m| m.is_file())
                .map(|m| m.len())
                .unwrap_or_default()
        })
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotation_retains_valid_latest_and_previous_json_lines() {
        let dir = std::env::temp_dir().join(format!(
            "stoa-recorder-{}-{}",
            std::process::id(),
            timestamp_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("app.jsonl");
        let mut log = Recorder::with_limit(path.clone(), 300).unwrap();
        for n in 0..100 {
            log.record("sample", json!({"n": n})).unwrap();
        }
        drop(log);
        for file in [&path, &path.with_extension("previous.jsonl")] {
            let text = fs::read_to_string(file).unwrap();
            assert!(text.len() <= 300);
            assert!(!text.is_empty());
            for line in text.lines() {
                serde_json::from_str::<Value>(line).unwrap();
            }
        }
        assert!(fs::read_to_string(path).unwrap().contains("99"));
        fs::remove_dir_all(dir).unwrap();
    }
}
