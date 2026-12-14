//! Passive listener discovery. Never send traffic to a port to guess its protocol.
use super::AgentManager;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io;
use std::time::Duration;
use stoa_domain::PaneId;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use tokio::time::Instant;

pub(super) type Cache = Option<(Instant, Ports)>;
type Ports = BTreeMap<PaneId, BTreeSet<u16>>;

impl AgentManager {
    pub(crate) async fn listening_ports(&self) -> io::Result<Ports> {
        let mut cache = self.server_ports.lock().await;
        if let Some((at, ports)) = cache.as_ref()
            && at.elapsed() < Duration::from_secs(5)
        {
            return Ok(ports.clone());
        }
        let mut roots = HashMap::new();
        let mut providers = HashSet::new();
        let inventory = self.hosted_panes().await;
        let sessions = self.hosted_sessions.lock().await;
        for (endpoint, pane) in inventory {
            let Some(session) = sessions
                .get(&pane.pane_id)
                .filter(|session| session.endpoint() == endpoint)
            else {
                continue;
            };
            let provider = session.provider_pid();
            for pid in pane.pids {
                if Some(pid) == provider {
                    providers.insert(pid);
                }
                roots
                    .entry(pid)
                    .and_modify(|owner| {
                        if *owner != Some(pane.pane_id) {
                            *owner = None;
                        }
                    })
                    .or_insert(Some(pane.pane_id));
            }
        }
        drop(sessions);
        let mut ports = Ports::new();
        if !roots.is_empty() {
            let sockets = listeners().await?;
            if !sockets.is_empty() {
                ports = stoa_text::spawn_blocking(move || {
                    let mut system = System::new().map_err(io::Error::other)?;
                    system.refresh_processes_specifics(
                        ProcessesToUpdate::All,
                        true,
                        ProcessRefreshKind::nothing(),
                    );
                    Ok::<_, io::Error>(attribute(&roots, &providers, sockets, |pid| {
                        system
                            .process(Pid::from_u32(pid))?
                            .parent()
                            .map(Pid::as_u32)
                    }))
                })
                .await
                .map_err(io::Error::other)??;
            }
        }
        *cache = Some((Instant::now(), ports.clone()));
        Ok(ports)
    }
}

fn attribute(
    roots: &HashMap<u32, Option<PaneId>>,
    providers: &HashSet<u32>,
    sockets: Vec<(u32, u16)>,
    parent: impl Fn(u32) -> Option<u32>,
) -> Ports {
    let mut owners = HashMap::new();
    for (listener, port) in sockets {
        let mut pid = listener;
        let mut seen = HashSet::new();
        // A provider can own internal listeners (e.g. language servers). Its
        // descendants still belong to the Pane, as do direct ACP terminal listeners.
        let owner = loop {
            if pid == listener && providers.contains(&pid) {
                break None;
            }
            if let Some(root) = roots.get(&pid) {
                break *root;
            }
            if !seen.insert(pid) {
                break None;
            }
            let Some(next) = parent(pid) else {
                break None;
            };
            pid = next;
        };
        owners
            .entry(port)
            .and_modify(|old| {
                if *old != owner {
                    *old = None
                }
            })
            .or_insert(owner);
    }
    let mut result = Ports::new();
    for (port, owner) in owners {
        if let Some(id) = owner {
            result.entry(id).or_default().insert(port);
        }
    }
    result
}

fn local_port(address: &str) -> Option<u16> {
    let (host, port) = address.rsplit_once(':')?;
    if !matches!(host, "*" | "0.0.0.0" | "[::]" | "127.0.0.1" | "[::1]") {
        return None;
    }
    port.parse().ok().filter(|p| *p != 0)
}

#[cfg(any(test, target_os = "macos"))]
fn mac_listeners(text: &str) -> Vec<(u32, u16)> {
    let mut pid = None;
    text.lines()
        .filter_map(|line| {
            if let Some(p) = line.strip_prefix('p') {
                pid = p.parse().ok();
                return None;
            }
            Some((pid?, local_port(line.strip_prefix('n')?)?))
        })
        .collect()
}

#[cfg(any(test, target_os = "linux"))]
fn linux_listeners(text: &str) -> Vec<(u32, u16)> {
    let mut out = vec![];
    for line in text.lines() {
        let Some(port) = line.split_whitespace().nth(3).and_then(local_port) else {
            continue;
        };
        for field in line.split("pid=").skip(1) {
            if let Some(pid) = field.split_once(',').and_then(|(s, _)| s.parse().ok()) {
                out.push((pid, port));
            }
        }
    }
    out
}

#[cfg(any(test, windows))]
fn windows_listeners(text: &str) -> Vec<(u32, u16)> {
    text.lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            if parts.next()? != "TCP" {
                return None;
            }
            let port = local_port(parts.next()?)?;
            if !parts.next()?.ends_with(":0") {
                return None;
            }
            Some((parts.next_back()?.parse().ok()?, port))
        })
        .collect()
}

async fn listeners() -> io::Result<Vec<(u32, u16)>> {
    #[cfg(target_os = "macos")]
    let (name, args, parse) = (
        "/usr/sbin/lsof",
        &["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"],
        mac_listeners,
    );
    #[cfg(target_os = "linux")]
    let (name, args, parse) = ("ss", &["-H", "-lntp"], linux_listeners);
    #[cfg(windows)]
    let (name, args, parse) = ("netstat.exe", &["-ano"], windows_listeners);
    let mut command = crate::process::async_command(name);
    command.args(args).kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(3), command.output())
        .await
        .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??;
    // lsof returns 1 with no output when the selection contains no files.
    if !output.status.success()
        && !(cfg!(target_os = "macos")
            && output.status.code() == Some(1)
            && output.stderr.is_empty()
            && output.stdout.is_empty())
    {
        return Err(io::Error::other(format!("{name}: {}", output.status)));
    }
    Ok(parse(&String::from_utf8_lossy(&output.stdout)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn listeners_are_local_and_owned_by_one_pane() {
        let mac = mac_listeners("p23\nn*:5173\nn[::1]:5173\nn10.0.0.4:80\np24\nn127.0.0.1:3000");
        assert_eq!(mac, [(23, 5173), (23, 5173), (24, 3000)]);
        assert_eq!(
            linux_listeners("LISTEN 0 128 0.0.0.0:5173 0.0.0.0:* users:((\"node\",pid=23,fd=6))"),
            [(23, 5173)]
        );
        assert_eq!(
            windows_listeners(
                " TCP [::]:5173 [::]:0 LISTENING 23\n TCP 127.0.0.1:80 127.0.0.1:1234 ESTABLISHED 24"
            ),
            [(23, 5173)]
        );
        let pane = PaneId::new();
        let roots = HashMap::from([(21, Some(pane)), (24, None), (30, Some(pane))]);
        let providers = HashSet::from([21]);
        let mut listeners = mac;
        listeners.extend([(21, 58692), (21, 58693), (30, 8080), (31, 8081)]);
        let ports = attribute(&roots, &providers, listeners, |pid| pid.checked_sub(1));
        assert_eq!(ports[&pane], BTreeSet::from([5173, 8080, 8081]));
        for shared in [21, 24] {
            let sockets = vec![(23, 5173), (shared, 5173)];
            assert!(attribute(&roots, &providers, sockets, |pid| pid.checked_sub(1)).is_empty());
        }
    }
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn real_listener_is_found_and_removed() {
        let socket = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let target = (std::process::id(), socket.local_addr().unwrap().port());
        assert!(listeners().await.unwrap().contains(&target));
        drop(socket);
        assert!(!listeners().await.unwrap().contains(&target));
    }
}
