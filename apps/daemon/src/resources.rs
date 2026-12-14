use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDescriptorUsage {
    pub open: u64,
    pub soft_limit: Option<u64>,
    pub headroom: Option<u64>,
}

impl FileDescriptorUsage {
    #[must_use]
    pub fn for_process(pid: u32) -> Option<Self> {
        let open = open_file_descriptors(pid)?;
        let soft_limit = soft_limit();
        Some(Self {
            open,
            soft_limit,
            headroom: soft_limit.map(|limit| limit.saturating_sub(open)),
        })
    }

    #[must_use]
    pub fn low_headroom(self) -> bool {
        self.soft_limit.is_some_and(|limit| {
            self.headroom.unwrap_or_default() < 256
                || self.open.saturating_mul(100) >= limit.saturating_mul(80)
        })
    }
}

#[cfg(unix)]
fn soft_limit() -> Option<u64> {
    let mut limit = std::mem::MaybeUninit::<libc::rlimit>::uninit();
    let result = unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, limit.as_mut_ptr()) };
    if result != 0 {
        return None;
    }
    let limit = unsafe { limit.assume_init() }.rlim_cur;
    (limit != libc::RLIM_INFINITY).then_some(limit)
}

#[cfg(windows)]
fn soft_limit() -> Option<u64> {
    None
}

#[cfg(target_os = "linux")]
fn open_file_descriptors(pid: u32) -> Option<u64> {
    Some(std::fs::read_dir(format!("/proc/{pid}/fd")).ok()?.count() as u64)
}

#[cfg(target_os = "macos")]
fn open_file_descriptors(pid: u32) -> Option<u64> {
    const MAX_ENTRIES: usize = 1 << 20;
    let entry_size = std::mem::size_of::<libc::proc_fdinfo>();
    let mut entries = 256_usize;
    while entries <= MAX_ENTRIES {
        let mut buffer = Vec::<std::mem::MaybeUninit<libc::proc_fdinfo>>::with_capacity(entries);
        let buffer_bytes = entries.checked_mul(entry_size)?;
        let written = unsafe {
            libc::proc_pidinfo(
                pid as libc::c_int,
                libc::PROC_PIDLISTFDS,
                0,
                buffer.as_mut_ptr().cast(),
                buffer_bytes.try_into().ok()?,
            )
        };
        if written <= 0 {
            return None;
        }
        let written = written as usize;
        if written < buffer_bytes {
            return Some((written / entry_size) as u64);
        }
        entries = entries.checked_mul(2)?;
    }
    None
}

#[cfg(windows)]
fn open_file_descriptors(_pid: u32) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_process_usage_has_consistent_headroom() {
        #[cfg(unix)]
        {
            let usage = FileDescriptorUsage::for_process(std::process::id()).unwrap();
            assert!(usage.open >= 3);
            if let Some(limit) = usage.soft_limit {
                assert_eq!(usage.headroom, Some(limit.saturating_sub(usage.open)));
            }
        }
    }

    #[test]
    fn low_headroom_detects_absolute_and_proportional_pressure() {
        assert!(
            FileDescriptorUsage {
                open: 240,
                soft_limit: Some(256),
                headroom: Some(16),
            }
            .low_headroom()
        );
        assert!(
            FileDescriptorUsage {
                open: 800,
                soft_limit: Some(1_000),
                headroom: Some(200),
            }
            .low_headroom()
        );
        assert!(
            !FileDescriptorUsage {
                open: 100,
                soft_limit: Some(1_000),
                headroom: Some(900),
            }
            .low_headroom()
        );
    }
}
