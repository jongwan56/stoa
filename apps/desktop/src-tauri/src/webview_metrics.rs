//! Memory and CPU of the main window's own WebView processes, which the hosted Web reads through
//! `webview_process_metrics` at every OpenTelemetry metric export (`processMetricsV1`). Only
//! numbers and fixed process kinds cross the bridge.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::Serialize;
use tauri::{State, WebviewWindow};

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMetric {
    pub pid: u32,
    pub kind: &'static str,
    pub resident_bytes: u64,
    /// Physical footprint on macOS, private bytes on Windows.
    pub footprint_bytes: Option<u64>,
    /// CPU time per wall second since this process's previous sample; one busy core is 1.
    pub cpu: Option<f64>,
}

/// One reading of a process, before CPU time becomes a rate.
#[derive(Clone, Copy, Debug)]
struct Reading {
    resident: u64,
    footprint: Option<u64>,
    cpu_time: Duration,
}

/// The previous CPU time of each process, so a call reports usage since the last one.
#[derive(Default)]
pub struct WebviewMetricsState {
    previous: Mutex<HashMap<u32, (Instant, Duration)>>,
}

impl WebviewMetricsState {
    fn metrics(
        &self,
        now: Instant,
        readings: Vec<(u32, &'static str, Reading)>,
    ) -> Vec<ProcessMetric> {
        let mut previous = self
            .previous
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut next = HashMap::with_capacity(readings.len());
        let metrics = readings
            .into_iter()
            .map(|(pid, kind, reading)| {
                let cpu = previous.get(&pid).and_then(|(at, cpu_time)| {
                    let wall = now.checked_duration_since(*at)?.as_secs_f64();
                    let used = reading.cpu_time.checked_sub(*cpu_time)?.as_secs_f64();
                    (wall > 0.0).then_some(used / wall)
                });
                next.insert(pid, (now, reading.cpu_time));
                ProcessMetric {
                    pid,
                    kind,
                    resident_bytes: reading.resident,
                    footprint_bytes: reading.footprint,
                    cpu,
                }
            })
            .collect();
        // Processes that ended are forgotten, so a reused PID starts without a rate.
        *previous = next;
        metrics
    }
}

#[tauri::command]
pub async fn webview_process_metrics(
    window: WebviewWindow,
    state: State<'_, WebviewMetricsState>,
) -> Result<Vec<ProcessMetric>, String> {
    if window.label() != crate::main_window::LABEL {
        return Err("only the main window reports its WebView processes".into());
    }
    let processes = webview_processes(&window).await?;
    let now = Instant::now();
    let readings = processes
        .into_iter()
        .filter_map(|(pid, kind)| platform::read(pid).map(|reading| (pid, kind, reading)))
        .collect();
    Ok(state.metrics(now, readings))
}

/// The WebView's processes and their kinds, asked of the WebView on the main thread.
async fn webview_processes(window: &WebviewWindow) -> Result<Vec<(u32, &'static str)>, String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |webview| {
            let _ = sender.send(platform::processes(&webview));
        })
        .map_err(|error| error.to_string())?;
    receiver
        .await
        .map_err(|_| "the WebView did not answer".to_string())
}

#[cfg(target_os = "macos")]
mod platform {
    use super::Reading;
    use std::{sync::OnceLock, time::Duration};

    unsafe extern "C" {
        fn stoa_webview_process_identifiers(
            webview: *mut std::ffi::c_void,
            web_content: *mut i32,
            gpu: *mut i32,
        );
        fn mach_timebase_info(info: *mut MachTimebaseInfo) -> i32;
    }

    #[repr(C)]
    #[derive(Default)]
    struct MachTimebaseInfo {
        numer: u32,
        denom: u32,
    }

    /// The WKWebView's WebContent process and, where WebKit reports one, its GPU process.
    pub(super) fn processes(webview: &tauri::webview::PlatformWebview) -> Vec<(u32, &'static str)> {
        let (mut web_content, mut gpu) = (0, 0);
        // SAFETY: `with_webview` calls back on the main thread with this window's live WKWebView;
        // the shim only reads two process identifiers from it.
        unsafe { stoa_webview_process_identifiers(webview.inner(), &mut web_content, &mut gpu) };
        [(web_content, "webContent"), (gpu, "gpu")]
            .into_iter()
            .filter_map(|(pid, kind)| Some((u32::try_from(pid).ok().filter(|pid| *pid > 0)?, kind)))
            .collect()
    }

    pub(super) fn read(pid: u32) -> Option<Reading> {
        let pid = libc::c_int::try_from(pid).ok()?;
        let mut info = std::mem::MaybeUninit::<libc::rusage_info_v2>::zeroed();
        // SAFETY: `info` is a writable buffer of the size the RUSAGE_INFO_V2 flavor fills.
        let status =
            unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, info.as_mut_ptr().cast()) };
        if status != 0 {
            return None;
        }
        // SAFETY: proc_pid_rusage returned success, so the buffer is initialized.
        let info = unsafe { info.assume_init() };
        Some(Reading {
            resident: info.ri_resident_size,
            footprint: Some(info.ri_phys_footprint),
            cpu_time: mach_time(info.ri_user_time.saturating_add(info.ri_system_time)),
        })
    }

    /// rusage CPU times count Mach absolute time units, which are not nanoseconds on Apple
    /// silicon.
    fn mach_time(units: u64) -> Duration {
        static TIMEBASE: OnceLock<(u64, u64)> = OnceLock::new();
        let (numer, denom) = *TIMEBASE.get_or_init(|| {
            let mut info = MachTimebaseInfo::default();
            // SAFETY: `info` is a valid, writable timebase struct.
            let status = unsafe { mach_timebase_info(&mut info) };
            if status != 0 || info.denom == 0 {
                (1, 1)
            } else {
                (u64::from(info.numer), u64::from(info.denom))
            }
        });
        let nanos = u128::from(units) * u128::from(numer) / u128::from(denom);
        Duration::from_nanos(u64::try_from(nanos).unwrap_or(u64::MAX))
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::Reading;
    use std::time::Duration;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_KIND, COREWEBVIEW2_PROCESS_KIND_BROWSER,
        COREWEBVIEW2_PROCESS_KIND_GPU, COREWEBVIEW2_PROCESS_KIND_PPAPI_BROKER,
        COREWEBVIEW2_PROCESS_KIND_PPAPI_PLUGIN, COREWEBVIEW2_PROCESS_KIND_RENDERER,
        COREWEBVIEW2_PROCESS_KIND_SANDBOX_HELPER, COREWEBVIEW2_PROCESS_KIND_UTILITY,
        ICoreWebView2Environment8,
    };
    use windows::{
        Win32::{
            Foundation::{CloseHandle, FILETIME},
            System::{
                ProcessStatus::{
                    GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
                },
                Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
            },
        },
        core::Interface,
    };

    const MAX_PROCESSES: u32 = 32;

    /// Every process of the WebView2 environment: its browser process and the renderer, GPU and
    /// utility children it reports.
    pub(super) fn processes(webview: &tauri::webview::PlatformWebview) -> Vec<(u32, &'static str)> {
        let result = (|| -> windows::core::Result<Vec<(u32, &'static str)>> {
            // SAFETY: `with_webview` runs on the UI thread that owns the WebView2 environment.
            unsafe {
                let infos = webview
                    .environment()
                    .cast::<ICoreWebView2Environment8>()?
                    .GetProcessInfos()?;
                let mut count = 0;
                infos.Count(&mut count)?;
                let mut processes = Vec::new();
                for index in 0..count.min(MAX_PROCESSES) {
                    let info = infos.GetValueAtIndex(index)?;
                    let mut pid = 0;
                    let mut kind = COREWEBVIEW2_PROCESS_KIND(-1);
                    info.ProcessId(&mut pid)?;
                    info.Kind(&mut kind)?;
                    if let Ok(pid) = u32::try_from(pid)
                        && pid > 0
                    {
                        processes.push((pid, kind_label(kind)));
                    }
                }
                Ok(processes)
            }
        })();
        result.unwrap_or_default()
    }

    fn kind_label(kind: COREWEBVIEW2_PROCESS_KIND) -> &'static str {
        match kind {
            COREWEBVIEW2_PROCESS_KIND_BROWSER => "browser",
            COREWEBVIEW2_PROCESS_KIND_RENDERER => "renderer",
            COREWEBVIEW2_PROCESS_KIND_GPU => "gpu",
            COREWEBVIEW2_PROCESS_KIND_UTILITY => "utility",
            COREWEBVIEW2_PROCESS_KIND_SANDBOX_HELPER => "sandboxHelper",
            COREWEBVIEW2_PROCESS_KIND_PPAPI_PLUGIN => "ppapiPlugin",
            COREWEBVIEW2_PROCESS_KIND_PPAPI_BROKER => "ppapiBroker",
            _ => "other",
        }
    }

    pub(super) fn read(pid: u32) -> Option<Reading> {
        // SAFETY: the handle is used only for the two queries below and closed afterwards.
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut counters = PROCESS_MEMORY_COUNTERS_EX {
                cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
                ..Default::default()
            };
            let memory = GetProcessMemoryInfo(
                process,
                (&raw mut counters).cast::<PROCESS_MEMORY_COUNTERS>(),
                counters.cb,
            );
            let (mut created, mut exited, mut kernel, mut user) = (
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
            );
            let times = GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user);
            let _ = CloseHandle(process);
            memory.ok()?;
            times.ok()?;
            Some(Reading {
                resident: counters.WorkingSetSize as u64,
                footprint: Some(counters.PrivateUsage as u64),
                cpu_time: filetime(kernel).saturating_add(filetime(user)),
            })
        }
    }

    /// A FILETIME duration counts 100-nanosecond intervals.
    fn filetime(time: FILETIME) -> Duration {
        let ticks = (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
        Duration::from_nanos(ticks.saturating_mul(100))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reading(cpu_ms: u64) -> Reading {
        Reading {
            resident: 10,
            footprint: Some(20),
            cpu_time: Duration::from_millis(cpu_ms),
        }
    }

    #[test]
    fn cpu_is_a_rate_since_the_previous_sample_and_ended_processes_are_forgotten() {
        let state = WebviewMetricsState::default();
        let start = Instant::now();
        let first = state.metrics(
            start,
            vec![(7, "webContent", reading(1_000)), (8, "gpu", reading(0))],
        );
        assert_eq!(first[0].cpu, None);
        assert_eq!(first[0].footprint_bytes, Some(20));
        let second = state.metrics(
            start + Duration::from_secs(2),
            vec![(7, "webContent", reading(2_000))],
        );
        assert_eq!(second.len(), 1);
        assert!((second[0].cpu.unwrap() - 0.5).abs() < 1e-9);
        let third = state.metrics(
            start + Duration::from_secs(3),
            vec![(8, "gpu", reading(100))],
        );
        assert_eq!(third[0].cpu, None);
    }

    #[test]
    fn serializes_numbers_and_fixed_labels_only() {
        let value = serde_json::to_value(ProcessMetric {
            pid: 7,
            kind: "webContent",
            resident_bytes: 1,
            footprint_bytes: None,
            cpu: None,
        })
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "pid": 7,
                "kind": "webContent",
                "residentBytes": 1,
                "footprintBytes": null,
                "cpu": null
            })
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reads_this_process() {
        let reading = platform::read(std::process::id()).expect("own process");
        assert!(reading.resident > 0);
        assert!(reading.footprint.is_some_and(|bytes| bytes > 0));
    }
}
