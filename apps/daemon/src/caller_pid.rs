//! Identifies which Agent Pane (if any) owns the process calling `control.sock` / the local
//! control named pipe, by walking the caller's OS parent-PID chain without injecting any
//! Stoa-specific environment variable into agent sessions.
use std::collections::HashSet;

use stoa_domain::PaneId;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

#[cfg(target_os = "macos")]
pub(crate) fn unix_peer_pid(stream: &tokio::net::UnixStream) -> Option<u32> {
    use std::os::unix::io::AsRawFd;
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let ok = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast::<libc::c_void>(),
            &mut len,
        )
    };
    (ok == 0 && pid > 0)
        .then(|| u32::try_from(pid).ok())
        .flatten()
}

#[cfg(all(unix, not(target_os = "macos")))]
pub(crate) fn unix_peer_pid(stream: &tokio::net::UnixStream) -> Option<u32> {
    stream
        .peer_cred()
        .ok()
        .and_then(|cred| cred.pid())
        .and_then(|pid| u32::try_from(pid).ok())
}

#[cfg(windows)]
pub(crate) fn windows_pipe_peer_pid(
    server: &tokio::net::windows::named_pipe::NamedPipeServer,
) -> Option<u32> {
    use std::os::windows::io::AsRawHandle;
    let mut pid: u32 = 0;
    let ok = unsafe {
        windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId(
            server.as_raw_handle(),
            &mut pid,
        )
    };
    (ok != 0 && pid > 0).then_some(pid)
}

/// Returns `[pid, ppid, pppid, ...]` from nearest child to oldest ancestor (capped at 64 hops).
pub(crate) fn ancestor_pids(pid: u32) -> Vec<u32> {
    let Ok(mut system) = System::new() else {
        return vec![pid];
    };
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    let mut chain = Vec::new();
    let mut seen = HashSet::new();
    let mut current = Some(Pid::from_u32(pid));
    while let Some(id) = current {
        if chain.len() >= 64 || !seen.insert(id) {
            break;
        }
        chain.push(id.as_u32());
        current = system.process(id).and_then(|process| process.parent());
    }
    chain
}

/// Matches the nearest ancestor PID against the live child PIDs of each Agent Pane.
pub(crate) fn match_pane_from_ancestors(
    ancestors: &[u32],
    pane_pids: &[(PaneId, Vec<u32>)],
) -> Option<PaneId> {
    for &ancestor in ancestors {
        if let Some((pane_id, _)) = pane_pids.iter().find(|(_, pids)| pids.contains(&ancestor)) {
            return Some(*pane_id);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nearest_matching_ancestor_pane_wins() {
        let outer = PaneId::new();
        let inner = PaneId::new();
        let ancestors = [500, 400, 300, 200, 1];
        let panes = vec![(outer, vec![200]), (inner, vec![400, 401])];
        assert_eq!(match_pane_from_ancestors(&ancestors, &panes), Some(inner));
        assert_eq!(match_pane_from_ancestors(&[999, 1], &panes), None);
    }

    #[test]
    fn current_process_ancestors_start_with_self() {
        let self_pid = std::process::id();
        let chain = ancestor_pids(self_pid);
        assert_eq!(chain.first().copied(), Some(self_pid));
    }
}
