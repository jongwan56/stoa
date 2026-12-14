//! Memory and CPU metrics for a set of local processes chosen at every sample.
//!
//! A background thread samples the process table every [`SAMPLE_INTERVAL`]; the exported gauges
//! read the latest sample. Each process is one series, identified by `process.pid` plus the
//! selector's attributes. Only Stoa processes carry `process.executable.name`.
//!
//! - `process.memory.usage` (By): resident set size.
//! - `stoa.process.memory.footprint` (By, macOS only): physical footprint, the value Activity
//!   Monitor and `footprint` report, including compressed and swapped dirty memory.
//! - `process.cpu.utilization` (1): CPU time used per wall second over the last interval, so one
//!   busy core is 1.0.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    ffi::OsStr,
    sync::{Arc, Mutex},
    time::Duration,
};

use opentelemetry::{KeyValue, global};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

/// How often the process table is sampled.
pub const SAMPLE_INTERVAL: Duration = Duration::from_secs(30);

/// Read-only view of the sampled process table handed to the selector.
pub struct Table<'a> {
    system: &'a System,
}

/// One process in the table.
pub struct ProcessView<'a> {
    pub pid: u32,
    pub parent: Option<u32>,
    pub name: &'a OsStr,
    pub args: &'a [std::ffi::OsString],
}

impl<'a> Table<'a> {
    pub fn get(&self, pid: u32) -> Option<ProcessView<'a>> {
        self.system.process(Pid::from_u32(pid)).map(view)
    }

    pub fn iter(&self) -> impl Iterator<Item = ProcessView<'a>> + 'a {
        self.system.processes().values().map(view)
    }

    /// Every process whose ancestry reaches one of `roots`, excluding the roots themselves.
    pub fn descendants(&self, roots: &[u32]) -> Vec<u32> {
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        for process in self.iter() {
            if let Some(parent) = process.parent {
                children.entry(parent).or_default().push(process.pid);
            }
        }
        let mut seen: HashSet<u32> = roots.iter().copied().collect();
        let mut queue: VecDeque<u32> = roots.iter().copied().collect();
        let mut found = Vec::new();
        while let Some(pid) = queue.pop_front() {
            for &child in children.get(&pid).map(Vec::as_slice).unwrap_or_default() {
                if seen.insert(child) {
                    found.push(child);
                    queue.push_back(child);
                }
            }
        }
        found
    }
}

fn view(process: &sysinfo::Process) -> ProcessView<'_> {
    ProcessView {
        pid: process.pid().as_u32(),
        parent: process.parent().map(Pid::as_u32),
        name: process.name(),
        args: process.cmd(),
    }
}

/// A sampled process and the attributes safe to export for it.
pub struct SelectedProcess {
    pub pid: u32,
    attributes: Vec<KeyValue>,
    own_executable: bool,
}

impl SelectedProcess {
    pub fn stoa(pid: u32, attributes: Vec<KeyValue>) -> Self {
        Self {
            pid,
            attributes,
            own_executable: true,
        }
    }

    pub fn external(pid: u32, attributes: Vec<KeyValue>) -> Self {
        Self {
            pid,
            attributes,
            own_executable: false,
        }
    }

    pub fn metric_attributes(self, name: &OsStr) -> Vec<KeyValue> {
        let mut attributes = self.attributes;
        attributes.push(KeyValue::new("process.pid", i64::from(self.pid)));
        if self.own_executable {
            let name = name.to_string_lossy();
            let basename = name.rsplit(['/', '\\']).next().unwrap_or(&name);
            attributes.push(KeyValue::new(
                "process.executable.name",
                basename.to_owned(),
            ));
        }
        attributes
    }
}

/// Chooses the processes to report and the attributes of each.
pub type Selector = dyn Fn(&Table<'_>) -> Vec<SelectedProcess> + Send + Sync;

struct Sample {
    attributes: Vec<KeyValue>,
    resident: u64,
    footprint: Option<u64>,
    cpu: f64,
}

/// Starts sampling and registers the gauges on the global meter provider. Call after
/// [`crate::Telemetry::start`].
pub fn observe(selector: Box<Selector>) {
    let samples: Arc<Mutex<Vec<Sample>>> = Arc::default();
    let writer = samples.clone();
    let started = std::thread::Builder::new()
        .name("stoa-process-metrics".into())
        .spawn(move || {
            let Ok(mut system) = System::new() else {
                return;
            };
            let refresh = ProcessRefreshKind::nothing()
                .with_memory()
                .with_cpu()
                .with_cmd(UpdateKind::OnlyIfNotSet);
            loop {
                system.refresh_processes_specifics(ProcessesToUpdate::All, true, refresh);
                let table = Table { system: &system };
                let next = selector(&table)
                    .into_iter()
                    .filter_map(|selected| {
                        let pid = selected.pid;
                        let process = system.process(Pid::from_u32(pid))?;
                        Some(Sample {
                            attributes: selected.metric_attributes(process.name()),
                            resident: process.memory(),
                            footprint: footprint(pid),
                            cpu: f64::from(process.cpu_usage()) / 100.0,
                        })
                    })
                    .collect();
                if let Ok(mut samples) = writer.lock() {
                    *samples = next;
                }
                std::thread::sleep(SAMPLE_INTERVAL);
            }
        });
    if started.is_err() {
        return;
    }

    let meter = global::meter("stoa.process");
    let read = samples.clone();
    meter
        .u64_observable_gauge("process.memory.usage")
        .with_unit("By")
        .with_description("Resident set size")
        .with_callback(move |observer| {
            if let Ok(samples) = read.lock() {
                for sample in samples.iter() {
                    observer.observe(sample.resident, &sample.attributes);
                }
            }
        })
        .build();
    if cfg!(target_os = "macos") {
        let read = samples.clone();
        meter
            .u64_observable_gauge("stoa.process.memory.footprint")
            .with_unit("By")
            .with_description("Physical footprint")
            .with_callback(move |observer| {
                if let Ok(samples) = read.lock() {
                    for sample in samples.iter() {
                        if let Some(footprint) = sample.footprint {
                            observer.observe(footprint, &sample.attributes);
                        }
                    }
                }
            })
            .build();
    }
    meter
        .f64_observable_gauge("process.cpu.utilization")
        .with_unit("1")
        .with_description("CPU time per wall second over the last sample interval")
        .with_callback(move |observer| {
            if let Ok(samples) = samples.lock() {
                for sample in samples.iter() {
                    observer.observe(sample.cpu, &sample.attributes);
                }
            }
        })
        .build();
}

/// The macOS physical footprint of `pid`, when this user may inspect it.
#[cfg(target_os = "macos")]
pub fn footprint(pid: u32) -> Option<u64> {
    let pid = libc::c_int::try_from(pid).ok()?;
    let mut info = std::mem::MaybeUninit::<libc::rusage_info_v2>::zeroed();
    // SAFETY: `info` is a writable buffer of the size the RUSAGE_INFO_V2 flavor fills.
    let status =
        unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, info.as_mut_ptr().cast()) };
    if status != 0 {
        return None;
    }
    // SAFETY: proc_pid_rusage returned success, so the buffer is initialized.
    Some(unsafe { info.assume_init() }.ri_phys_footprint)
}

#[cfg(not(target_os = "macos"))]
pub fn footprint(_pid: u32) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_current_process_is_found_and_has_no_descendants_of_its_own_parent_loop() {
        let mut system = System::new().expect("process table");
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cmd(UpdateKind::OnlyIfNotSet),
        );
        let table = Table { system: &system };
        let me = std::process::id();
        let process = table.get(me).expect("current process");
        assert_eq!(process.pid, me);
        let parent = process.parent.expect("parent");
        assert!(table.descendants(&[parent]).contains(&me));
        assert!(!table.descendants(&[me]).contains(&me));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn footprint_of_the_current_process_is_positive() {
        assert!(footprint(std::process::id()).is_some_and(|bytes| bytes > 0));
    }
}
