//! Tests that run the real Server and Daemon together over loopback sockets. Neither app depends on
//! the other; this crate depends on both, and the Daemon's `test-support` feature provides its
//! fixtures. The library itself is empty.
#[cfg(all(test, unix))]
mod daemon_restart;
#[cfg(test)]
mod file_download;
#[cfg(test)]
mod registration;

#[cfg(test)]
struct TempDir(std::path::PathBuf);
#[cfg(test)]
impl TempDir {
    fn new() -> Self {
        let path =
            std::env::temp_dir().join(format!("stoa-integration-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}
#[cfg(test)]
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
