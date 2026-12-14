//! The monitor is a separate invocation of this executable, with no Tauri/WebView runtime.
//! Its shared mapping contains only lock-free numeric counters. A wedged UI, allocator or
//! IPC queue cannot prevent the monitor from noticing a hang and starting a dump worker.

use super::{
    BrowserSample,
    policy::{Detector, Observation},
    storage::{self, Recorder},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    ffi::c_void,
    fs::{self, OpenOptions},
    io,
    mem::size_of,
    os::windows::{io::AsRawHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command},
    sync::{
        OnceLock,
        atomic::{AtomicU64, Ordering},
        mpsc::{self, SyncSender},
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewWindow};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_REASON,
        COREWEBVIEW2_PROCESS_KIND, COREWEBVIEW2_PROCESS_KIND_RENDERER, ICoreWebView2Environment,
        ICoreWebView2Environment8, ICoreWebView2ProcessFailedEventArgs2,
    },
    ProcessFailedEventHandler, ProcessInfosChangedEventHandler,
};
use windows::{
    Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, HWND, LPARAM, LRESULT, WPARAM},
        System::{
            Diagnostics::{
                Debug::{
                    EXCEPTION_POINTERS, MINIDUMP_EXCEPTION_INFORMATION, MiniDumpNormal,
                    MiniDumpWithThreadInfo, MiniDumpWithUnloadedModules, MiniDumpWriteDump,
                    SetUnhandledExceptionFilter,
                },
                ToolHelp::{
                    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                    TH32CS_SNAPPROCESS,
                },
            },
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
                SetInformationJobObject,
            },
            Memory::{
                CreateFileMappingW, FILE_MAP_ALL_ACCESS, MEMORY_MAPPED_VIEW_ADDRESS, MapViewOfFile,
                PAGE_READWRITE, UnmapViewOfFile,
            },
            SystemInformation::GetTickCount64,
            Threading::{
                GetCurrentProcess, GetCurrentThreadId, GetExitCodeProcess, GetProcessTimes,
                OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
                PROCESS_SYNCHRONIZE, PROCESS_VM_READ, WaitForSingleObject,
            },
        },
        UI::WindowsAndMessaging::{
            CallNextHookEx, GA_ROOT, GUITHREADINFO, GetAncestor, GetForegroundWindow,
            GetGUIThreadInfo, GetWindowThreadProcessId, IsChild, IsIconic, IsWindowVisible, MSG,
            PM_REMOVE, SMTO_ABORTIFHUNG, SMTO_BLOCK, SendMessageTimeoutW, SetWindowsHookExW,
            WH_GETMESSAGE, WM_KEYDOWN, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_MOUSEHWHEEL,
            WM_MOUSEWHEEL, WM_NULL, WM_RBUTTONDOWN, WM_SYSKEYDOWN, WM_XBUTTONDOWN,
        },
    },
    core::{BOOL, Interface, PCWSTR, PWSTR},
};

const HELPER: &str = "--stoa-diagnostics-monitor";
const DUMP_HELPER: &str = "--stoa-diagnostics-dump";
const NO_WINDOW: u32 = 0x08000000;
const MAGIC: u64 = 0x5354_524f_4c4c_0001;
const FIELDS: usize = 48;
const ID: usize = 0;
const PID: usize = 1;
const STARTED: usize = 2;
const HWND_SLOT: usize = 3;
const UI_THREAD: usize = 4;
const UI_TICK: usize = 5;
const UI_PENDING: usize = 6;
const BROWSER_TICK: usize = 7;
const BROWSER_INPUT: usize = 8;
const BROWSER_FRAMES: usize = 9;
const BROWSER_VISIBLE: usize = 10;
const NATIVE_POINTER: usize = 11;
const NATIVE_WHEEL: usize = 12;
const NATIVE_KEY: usize = 13;
const NATIVE_INPUT_TICK: usize = 14;
const BROWSER_PID: usize = 15;
const NAVIGATION: usize = 16;
const CLOSE_TICK: usize = 17;
const EXIT_STAGE: usize = 18;
const CRASH_REQUEST: usize = 19;
const CRASH_DONE: usize = 20;
const CRASH_THREAD: usize = 21;
const CRASH_POINTER: usize = 22;
const CRASH_CODE: usize = 23;
const MONITOR_PID: usize = 24;
const DROPPED: usize = 25;
const WEBVIEW_FAILURE: usize = 26;
const STORAGE_ERRORS: usize = 27;
const OPERATION: usize = 28;
const OPERATION_TICK: usize = 29;
const PANIC: usize = 30;
const CREATED: usize = 31;
const CAPTURES: usize = 32;
const RENDERERS: usize = 33;
const MAX_RENDERERS: usize = 8;
/// 1 while the main frame shows a registered Server's page, whose browser probe reports.
const PROBED_PAGE: usize = RENDERERS + MAX_RENDERERS;
const _: () = assert!(PROBED_PAGE < FIELDS);

static STATE: OnceLock<Mapping> = OnceLock::new();
static EVENTS: OnceLock<SyncSender<(&'static str, Value)>> = OnceLock::new();

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

struct Mapping {
    view: MEMORY_MAPPED_VIEW_ADDRESS,
    _handle: Handle,
}
// Windows mappings are page aligned; every slot is an aligned lock-free AtomicU64. Neither
// process stores references or non-atomic objects in the view, or unmaps while a user exists.
unsafe impl Send for Mapping {}
unsafe impl Sync for Mapping {}
impl Mapping {
    fn open(path: &Path, create: bool) -> io::Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(create)
            .open(path)?;
        let bytes = size_of::<[AtomicU64; FIELDS]>();
        if create {
            file.set_len(bytes as u64)?;
        }
        if file.metadata()?.len() != bytes as u64 {
            return Err(io::Error::other("invalid diagnostics mapping"));
        }
        unsafe {
            let handle = Handle(CreateFileMappingW(
                HANDLE(file.as_raw_handle()),
                None,
                PAGE_READWRITE,
                0,
                bytes as u32,
                PCWSTR::null(),
            )?);
            let view = MapViewOfFile(handle.0, FILE_MAP_ALL_ACCESS, 0, 0, bytes);
            if view.Value.is_null() {
                return Err(io::Error::last_os_error());
            }
            let mapping = Self {
                view,
                _handle: handle,
            };
            if create {
                for index in 0..FIELDS {
                    mapping.slot(index).store(0, Ordering::Relaxed);
                }
                mapping.set(ID, MAGIC);
            } else if mapping.get(ID) != MAGIC {
                return Err(io::Error::other("unsupported diagnostics mapping"));
            }
            Ok(mapping)
        }
    }
    fn slot(&self, index: usize) -> &AtomicU64 {
        assert!(index < FIELDS);
        unsafe { &*self.view.Value.cast::<AtomicU64>().add(index) }
    }
    fn get(&self, index: usize) -> u64 {
        self.slot(index).load(Ordering::SeqCst)
    }
    fn set(&self, index: usize, value: u64) {
        self.slot(index).store(value, Ordering::SeqCst);
    }
    fn increment(&self, index: usize) {
        self.slot(index).fetch_add(1, Ordering::SeqCst);
    }
}
impl Drop for Mapping {
    fn drop(&mut self) {
        unsafe {
            let _ = UnmapViewOfFile(self.view);
        }
    }
}

fn tick() -> u64 {
    unsafe { GetTickCount64() }
}
fn creation_time(process: HANDLE) -> io::Result<u64> {
    let (mut created, mut exited, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    unsafe {
        GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user)?;
    }
    Ok((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}

fn root() -> io::Result<PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .map(|p| PathBuf::from(p).join("Stoa/diagnostics/desktop"))
        .ok_or_else(|| io::Error::other("LOCALAPPDATA unavailable"))
}

pub fn record(name: &'static str, data: Value) {
    if EVENTS
        .get()
        .is_some_and(|events| events.try_send((name, data)).is_err())
        && let Some(state) = STATE.get()
    {
        state.increment(DROPPED);
    }
}

pub fn start() -> io::Result<()> {
    let root = root()?;
    fs::create_dir_all(&root)?;
    prune(&root);
    let session = root.join(format!(
        "{}-{}",
        storage::timestamp_ms(),
        std::process::id()
    ));
    fs::create_dir(&session)?;
    let state = Mapping::open(&session.join("state.bin"), true)?;
    state.set(PID, u64::from(std::process::id()));
    state.set(STARTED, tick());
    state.set(CREATED, creation_time(unsafe { GetCurrentProcess() })?);
    STATE
        .set(state)
        .map_err(|_| io::Error::other("diagnostics already started"))?;
    let mut log = Recorder::new(session.join("app.jsonl"))?;
    log.record(
        "session_start",
        json!({"version": env!("STOA_DESKTOP_VERSION"), "commit": env!("STOA_BUILD_COMMIT"), "pid": std::process::id(), "schema": 1}),
    )?;
    fs::write(
        session.join("session.json"),
        serde_json::to_vec_pretty(&json!({
            "version": env!("STOA_DESKTOP_VERSION"), "commit": env!("STOA_BUILD_COMMIT"), "pid": std::process::id(), "startedAtMs": storage::timestamp_ms(),
            "schema": 1, "dumpKind": "stacks_modules_threads_no_full_heap"
        }))?,
    )?;
    let (sender, receiver) = mpsc::sync_channel(128);
    let _ = EVENTS.set(sender);
    thread::Builder::new()
        .name("diagnostics-log".into())
        .spawn(move || {
            while let Ok((name, data)) = receiver.recv() {
                if log.record(name, data).is_err()
                    && let Some(state) = STATE.get()
                {
                    state.increment(STORAGE_ERRORS);
                }
            }
        })?;
    // Keep the Child handle in a supervisor thread, both to reap it and to restart a failed
    // monitor. This does not touch the installed Daemon or launch another application window.
    thread::Builder::new()
        .name("diagnostics-supervisor".into())
        .spawn(move || {
            loop {
                match helper_command(HELPER, &session, None).and_then(|mut command| command.spawn())
                {
                    Ok(mut child) => {
                        record("monitor_started", json!({"pid": child.id()}));
                        let result = child.wait();
                        record(
                            "monitor_stopped",
                            json!({"exitCode": result.ok().and_then(|s| s.code())}),
                        );
                    }
                    Err(error) => record(
                        "monitor_start_failed",
                        json!({"osCode": error.raw_os_error()}),
                    ),
                }
                // Exit callbacks can themselves be followed by a stuck native destructor.
                // Keep supervising until the OS actually ends this process.
                thread::sleep(Duration::from_secs(5));
            }
        })?;
    unsafe {
        SetUnhandledExceptionFilter(Some(exception_filter));
    }
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        // Panic text can contain user content. Only record that it happened and capture stacks.
        if let Some(state) = STATE.get() {
            state.set(PANIC, 1);
            request_crash(state, 0, 0);
        }
        previous(info);
    }));
    Ok(())
}

pub fn browser_sample(sample: BrowserSample) {
    if let Some(state) = STATE.get() {
        state.set(BROWSER_TICK, tick());
        state.set(
            BROWSER_INPUT,
            u64::from(sample.pointer_down) + u64::from(sample.wheel),
        );
        state.set(BROWSER_FRAMES, u64::from(sample.frames));
        state.set(BROWSER_VISIBLE, u64::from(sample.visible));
    }
    record("browser_health", json!(sample));
}

/// A main-frame navigation started. `probed` is whether it loads a registered Server's page, whose
/// browser probe reports; the bundled start page has no probe, and other pages may not report.
pub fn navigation(probed: bool) {
    if let Some(s) = STATE.get() {
        s.increment(NAVIGATION);
        s.set(PROBED_PAGE, u64::from(probed));
        s.set(BROWSER_TICK, 0);
        s.set(BROWSER_INPUT, 0);
        s.set(BROWSER_FRAMES, 0);
    }
    record("navigation", json!({"probed": probed}));
}

pub fn attach(window: &WebviewWindow) -> Result<(), Box<dyn std::error::Error>> {
    let Some(state) = STATE.get() else {
        return Ok(());
    };
    state.set(HWND_SLOT, window.hwnd()?.0 as usize as u64);
    state.set(UI_THREAD, u64::from(unsafe { GetCurrentThreadId() }));
    state.set(UI_TICK, tick());
    // Thread-local hook only: never observe other applications or record key/button values.
    match unsafe {
        SetWindowsHookExW(
            WH_GETMESSAGE,
            Some(input_hook),
            None,
            state.get(UI_THREAD) as u32,
        )
    } {
        Ok(_) => record("input_hook_ready", json!({})),
        Err(error) => record("input_hook_failed", json!({"hresult": error.code().0})),
    }
    let app = window.app_handle().clone();
    thread::Builder::new()
        .name("diagnostics-ui-probe".into())
        .spawn(move || {
            loop {
                thread::sleep(Duration::from_secs(1));
                let Some(s) = STATE.get() else {
                    break;
                };
                if s.get(EXIT_STAGE) >= 2 {
                    break;
                }
                if s.slot(UI_PENDING)
                    .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                    && app
                        .run_on_main_thread(|| {
                            if let Some(s) = STATE.get() {
                                s.set(UI_TICK, tick());
                                s.set(UI_PENDING, 0);
                            }
                        })
                        .is_err()
                {
                    s.set(UI_PENDING, 0);
                }
            }
        })?;
    window.with_webview(|webview| {
        let result = (|| -> windows::core::Result<()> {
            unsafe {
                let core = webview.controller().CoreWebView2()?;
                let mut pid = 0;
                core.BrowserProcessId(&mut pid)?;
                let mut version = PWSTR::null();
                let version = if webview
                    .environment()
                    .BrowserVersionString(&mut version)
                    .is_ok()
                {
                    Some(webview2_com::take_pwstr(version))
                } else {
                    None
                };
                if let Some(s) = STATE.get() {
                    s.set(BROWSER_PID, u64::from(pid));
                }
                let mut token = 0;
                core.add_ProcessFailed(
                    &ProcessFailedEventHandler::create(Box::new(|_, args| {
                        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(-1);
                        let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON(-1);
                        let mut exit_code = 0;
                        if let Some(args) = args {
                            let _ = args.ProcessFailedKind(&mut kind);
                            if let Ok(args) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                                let _ = args.Reason(&mut reason);
                                let _ = args.ExitCode(&mut exit_code);
                            }
                        }
                        record(
                            "webview_process_failed",
                            json!({"kind": kind.0, "reason": reason.0, "exitCode": exit_code}),
                        );
                        if let Some(s) = STATE.get() {
                            s.increment(WEBVIEW_FAILURE);
                        }
                        Ok(())
                    })),
                    &mut token,
                )?;
                record(
                    "webview_probe_ready",
                    json!({"browserPid": pid, "runtimeVersion": version}),
                );
                if let Err(error) = track_webview_processes(&webview.environment()) {
                    record(
                        "webview_inventory_failed",
                        json!({"hresult": error.code().0}),
                    );
                }
            }
            Ok(())
        })();
        if let Err(error) = result {
            record("webview_probe_failed", json!({"hresult": error.code().0}));
        }
    })?;
    Ok(())
}

fn record_webview_processes(environment: &ICoreWebView2Environment) -> windows::core::Result<()> {
    unsafe {
        let infos = environment
            .cast::<ICoreWebView2Environment8>()?
            .GetProcessInfos()?;
        let mut count = 0;
        infos.Count(&mut count)?;
        let mut processes = Vec::new();
        let mut renderers = Vec::new();
        for index in 0..count.min(32) {
            let info = infos.GetValueAtIndex(index)?;
            let mut pid = 0;
            let mut kind = COREWEBVIEW2_PROCESS_KIND(-1);
            info.ProcessId(&mut pid)?;
            info.Kind(&mut kind)?;
            processes.push(json!({"pid": pid, "kind": kind.0}));
            if kind == COREWEBVIEW2_PROCESS_KIND_RENDERER && pid > 0 {
                renderers.push(pid as u64);
            }
        }
        if let Some(s) = STATE.get() {
            for index in 0..MAX_RENDERERS {
                s.set(
                    RENDERERS + index,
                    renderers.get(index).copied().unwrap_or_default(),
                );
            }
        }
        record("webview_processes", json!({"processes": processes}));
    }
    Ok(())
}

fn track_webview_processes(environment: &ICoreWebView2Environment) -> windows::core::Result<()> {
    record_webview_processes(environment)?;
    unsafe {
        let mut token = 0;
        environment
            .cast::<ICoreWebView2Environment8>()?
            .add_ProcessInfosChanged(
                &ProcessInfosChangedEventHandler::create(Box::new(|sender, _| {
                    if let Some(environment) = sender
                        && let Err(error) = record_webview_processes(&environment)
                    {
                        record(
                            "webview_inventory_failed",
                            json!({"hresult": error.code().0}),
                        );
                    }
                    Ok(())
                })),
                &mut token,
            )?;
    }
    Ok(())
}

unsafe extern "system" fn input_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0
        && wparam.0 == PM_REMOVE.0 as usize
        && let Some(s) = STATE.get()
    {
        let message = unsafe { &*(lparam.0 as *const MSG) };
        let root = HWND(s.get(HWND_SLOT) as usize as *mut c_void);
        // Native caption actions intentionally never reach the DOM. Count only WebView children.
        if unsafe { IsChild(root, message.hwnd).as_bool() }
            && !crate::windows_titlebar::is_caption_hwnd(message.hwnd)
        {
            let field = match message.message {
                WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN => {
                    Some(NATIVE_POINTER)
                }
                WM_MOUSEWHEEL | WM_MOUSEHWHEEL => Some(NATIVE_WHEEL),
                WM_KEYDOWN | WM_SYSKEYDOWN => Some(NATIVE_KEY),
                _ => None,
            };
            if let Some(field) = field {
                s.increment(field);
                s.set(NATIVE_INPUT_TICK, tick());
            }
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

pub struct Operation;
pub fn operation(id: u64) -> Operation {
    if let Some(s) = STATE.get() {
        s.set(OPERATION, id);
        s.set(OPERATION_TICK, tick());
    }
    Operation
}
impl Drop for Operation {
    fn drop(&mut self) {
        if let Some(s) = STATE.get() {
            s.set(OPERATION, 0);
        }
    }
}

pub fn lifecycle(event: &tauri::RunEvent) {
    let Some(s) = STATE.get() else {
        return;
    };
    match event {
        tauri::RunEvent::WindowEvent {
            event: tauri::WindowEvent::CloseRequested { .. },
            ..
        } => {
            s.set(CLOSE_TICK, tick());
            record("close_requested", json!({}));
        }
        tauri::RunEvent::WindowEvent {
            event: tauri::WindowEvent::Destroyed,
            ..
        } => record("window_destroyed", json!({})),
        tauri::RunEvent::WindowEvent {
            event: tauri::WindowEvent::Focused(focused),
            ..
        } => record("window_focus", json!({"focused": focused})),
        tauri::RunEvent::ExitRequested { code, .. } => {
            s.set(EXIT_STAGE, 1);
            record("exit_requested", json!({"code": code}));
        }
        tauri::RunEvent::Exit => {
            s.set(EXIT_STAGE, 2);
            record("event_loop_exit", json!({}));
        }
        _ => {}
    }
}

unsafe extern "system" fn exception_filter(pointers: *const EXCEPTION_POINTERS) -> i32 {
    if let Some(state) = STATE.get() {
        let code = if pointers.is_null() {
            0
        } else {
            unsafe { (*(*pointers).ExceptionRecord).ExceptionCode.0 as u32 }
        };
        request_crash(state, pointers as usize as u64, u64::from(code));
    }
    0 // EXCEPTION_CONTINUE_SEARCH: preserve normal Windows Error Reporting.
}

fn request_crash(state: &Mapping, pointers: u64, code: u64) {
    // The exception path performs no allocation, filesystem operations, or mutex acquisition.
    if state
        .slot(CRASH_REQUEST)
        .compare_exchange(0, u64::MAX, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    state.set(CRASH_THREAD, u64::from(unsafe { GetCurrentThreadId() }));
    state.set(CRASH_POINTER, pointers);
    state.set(CRASH_CODE, code);
    state.set(CRASH_REQUEST, 1);
    let started = tick();
    while state.get(CRASH_DONE) == 0 && tick().saturating_sub(started) < 8_000 {
        thread::sleep(Duration::from_millis(10));
    }
}

/// Helpers must be dispatched before initializing Tauri, notifications or another monitor.
pub fn dispatch_helper() -> bool {
    let args: Vec<_> = std::env::args_os().collect();
    let Some(mode) = args.get(1).and_then(|s| s.to_str()) else {
        return false;
    };
    if mode != HELPER && mode != DUMP_HELPER {
        return false;
    }
    let result = (|| -> io::Result<()> {
        let directory = args
            .get(2)
            .map(PathBuf::from)
            .ok_or_else(|| io::Error::other("missing session"))?;
        // Do not allow these private modes to write arbitrary directories or dump arbitrary PIDs.
        if directory.parent().map(Path::to_path_buf) != Some(root()?) {
            return Err(io::Error::other("invalid session directory"));
        }
        let state = Mapping::open(&directory.join("state.bin"), false)?;
        if mode == HELPER {
            monitor(&directory, &state)
        } else {
            let pid = args
                .get(3)
                .and_then(|s| s.to_str())
                .and_then(|s| s.parse::<u32>().ok())
                .ok_or_else(|| io::Error::other("missing dump pid"))?;
            let name = args
                .get(4)
                .and_then(|s| s.to_str())
                .filter(|s| {
                    s.starts_with("capture-")
                        && s.ends_with(".dmp")
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
                })
                .ok_or_else(|| io::Error::other("invalid dump filename"))?;
            let parent = state.get(PID) as u32;
            if pid != parent && !descendants(parent).contains(&pid) {
                return Err(io::Error::other("dump target is not a child"));
            }
            dump(&directory.join(name), pid, &state)
        }
    })();
    if let Err(error) = result {
        eprintln!("Desktop diagnostics helper failed: {error}");
        std::process::exit(1);
    }
    true
}

struct PendingDump {
    child: Child,
    path: PathBuf,
    started: Instant,
    parent: bool,
    _job: Handle,
}

fn contain_dump_worker(child: &Child) -> io::Result<Handle> {
    unsafe {
        let job = Handle(CreateJobObjectW(None, PCWSTR::null())?);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )?;
        AssignProcessToJobObject(job.0, HANDLE(child.as_raw_handle()))?;
        Ok(job)
    }
}

fn helper_command(
    mode: &str,
    directory: &Path,
    target: Option<(u32, &str)>,
) -> io::Result<Command> {
    let mut command = Command::new(std::env::current_exe()?);
    command.creation_flags(NO_WINDOW);
    #[cfg(not(test))]
    {
        command.arg(mode).arg(directory);
        if let Some((pid, name)) = target {
            command.arg(pid.to_string()).arg(name);
        }
    }
    #[cfg(test)]
    {
        // Test executables enter the Rust harness instead of main(). Exercise the identical
        // monitor and dump paths in isolated helper processes, never the installed app.
        command
            .args([
                "--exact",
                "diagnostics::windows::tests::helper_entry",
                "--nocapture",
            ])
            .env("STOA_DIAGNOSTIC_TEST_MODE", mode)
            .env("STOA_DIAGNOSTIC_TEST_DIRECTORY", directory);
        if let Some((pid, name)) = target {
            command
                .env("STOA_DIAGNOSTIC_TEST_PID", pid.to_string())
                .env("STOA_DIAGNOSTIC_TEST_FILE", name);
        }
    }
    Ok(command)
}

fn monitor(directory: &Path, state: &Mapping) -> io::Result<()> {
    let parent = state.get(PID) as u32;
    let process = Handle(unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            false,
            parent,
        )
    }?);
    if state.get(CREATED) != 0 && creation_time(process.0)? != state.get(CREATED) {
        return Err(io::Error::other("parent PID was reused"));
    }
    state.set(MONITOR_PID, u64::from(std::process::id()));
    let mut log = Recorder::new(directory.join("monitor.jsonl"))?;
    log.record(
        "monitor_ready",
        json!({"pid": std::process::id(), "parent": parent}),
    )?;
    let mut detector = Detector::default();
    let mut pending: Option<PendingDump> = None;
    let mut queue: VecDeque<u32> = VecDeque::new();
    let mut captures = state.get(CAPTURES);
    let mut sample_tick = 0;
    let mut webview_failure = state.get(WEBVIEW_FAILURE);
    let mut crash_seen = false;
    loop {
        let now = tick();
        if unsafe { WaitForSingleObject(process.0, 0) }.0 == 0 {
            let mut code = 0;
            unsafe {
                let _ = GetExitCodeProcess(process.0, &mut code);
            }
            log.record("process_exit", json!({"exitCode": code, "cleanEventLoopExit": state.get(EXIT_STAGE) == 2,
                "closeRequested": state.get(CLOSE_TICK) != 0, "panic": state.get(PANIC), "exceptionCode": state.get(CRASH_CODE)}))?;
            // A dump of a process that exited cannot complete. Reap any worker before leaving.
            if let Some(mut dump) = pending {
                let _ = dump.child.kill();
                let _ = dump.child.wait();
            }
            fs::write(directory.join("completed"), b"1")?;
            return Ok(());
        }
        if let Some(dump) = pending.as_mut() {
            let size = fs::metadata(&dump.path)
                .map(|m| m.len())
                .unwrap_or_default();
            let exceeded =
                size > storage::DUMP_BYTES || dump.started.elapsed() > Duration::from_secs(6);
            let result = dump.child.try_wait()?;
            if exceeded || result.is_some() {
                if exceeded {
                    let _ = dump.child.kill();
                    let _ = dump.child.wait();
                }
                let succeeded = !exceeded && result.is_some_and(|s| s.success()) && size > 0;
                log.record("dump_result", json!({"file": dump.path.file_name().and_then(|s| s.to_str()), "success": succeeded, "bytes": size, "limited": exceeded}))?;
                if !succeeded {
                    let _ = fs::remove_file(&dump.path);
                }
                if dump.parent && crash_seen {
                    state.set(CRASH_DONE, 1);
                }
                pending = None;
            }
        }
        let mut trigger = None;
        if state.get(CRASH_REQUEST) == 1 && !crash_seen {
            crash_seen = true;
            trigger = Some("native_exception_or_panic");
            // The exception thread waits at most eight seconds: prioritize its stack capture.
            if let Some(mut old) = pending.take() {
                let _ = old.child.kill();
                let _ = old.child.wait();
                let _ = fs::remove_file(old.path);
            }
            queue.clear();
        }
        if now.saturating_sub(sample_tick) >= 1_000 {
            sample_tick = now;
            let hwnd = HWND(state.get(HWND_SLOT) as usize as *mut c_void);
            if !hwnd.0.is_null() {
                let mut window_pid = 0;
                let thread_id = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut window_pid)) };
                let responsive = window_pid == parent
                    && unsafe {
                        SendMessageTimeoutW(
                            hwnd,
                            WM_NULL,
                            WPARAM(0),
                            LPARAM(0),
                            SMTO_ABORTIFHUNG | SMTO_BLOCK,
                            200,
                            None,
                        )
                    }
                    .0 != 0;
                let foreground = unsafe { GetAncestor(GetForegroundWindow(), GA_ROOT) } == hwnd;
                let visible =
                    unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() };
                let mut gui = GUITHREADINFO {
                    cbSize: size_of::<GUITHREADINFO>() as u32,
                    ..Default::default()
                };
                let gui_ok = unsafe { GetGUIThreadInfo(thread_id, &mut gui) }.is_ok();
                let observation = Observation {
                    now,
                    started: state.get(STARTED),
                    ui_responsive: responsive,
                    ui_tick: state.get(UI_TICK),
                    foreground,
                    visible: visible
                        && (state.get(BROWSER_VISIBLE) != 0 || state.get(BROWSER_TICK) == 0),
                    browser_tick: state.get(BROWSER_TICK),
                    native_inputs: state.get(NATIVE_POINTER) + state.get(NATIVE_WHEEL),
                    browser_inputs: state.get(BROWSER_INPUT),
                    browser_frames: state.get(BROWSER_FRAMES),
                    navigation: state.get(NAVIGATION),
                    probe_expected: state.get(PROBED_PAGE) != 0,
                    closing: state.get(CLOSE_TICK) != 0 || state.get(EXIT_STAGE) != 0,
                };
                log.record("native_health", json!({"tick": now, "responsive": responsive, "foreground": foreground, "visible": visible,
                    "uiAgeMs": now.saturating_sub(state.get(UI_TICK)), "browserAgeMs": now.saturating_sub(state.get(BROWSER_TICK)),
                    "nativePointer": state.get(NATIVE_POINTER), "nativeWheel": state.get(NATIVE_WHEEL), "nativeKey": state.get(NATIVE_KEY),
                    "browserInput": state.get(BROWSER_INPUT), "browserFrames": state.get(BROWSER_FRAMES), "probedPage": state.get(PROBED_PAGE) != 0, "guiAvailable": gui_ok,
                    "guiFlags": gui.flags.0, "focus": gui.hwndFocus.0 as usize, "capture": gui.hwndCapture.0 as usize,
                    "operation": state.get(OPERATION), "operationAgeMs": now.saturating_sub(state.get(OPERATION_TICK)),
                    "dropped": state.get(DROPPED), "storageErrors": state.get(STORAGE_ERRORS), "exitStage": state.get(EXIT_STAGE)}))?;
                trigger = trigger.or(detector.observe(observation));
            }
            if state.get(WEBVIEW_FAILURE) != webview_failure {
                webview_failure = state.get(WEBVIEW_FAILURE);
                trigger = trigger.or(Some("webview_process_failed"));
            }
        }
        if let Some(reason) = trigger {
            log.record(
                "incident",
                json!({"reason": reason, "capture": captures + 1}),
            )?;
            if (captures < 3 || reason == "native_exception_or_panic")
                && directory_dump_bytes(directory) < storage::SESSION_DUMP_BYTES
            {
                if queue.is_empty() && pending.is_none() {
                    captures += 1;
                    state.set(CAPTURES, captures);
                    queue.push_back(parent);
                    let browser = state.get(BROWSER_PID) as u32;
                    let children = descendants(parent);
                    if children.contains(&browser) {
                        queue.push_back(browser);
                    }
                    // Prefer renderers before utility/GPU children when applying the bound.
                    let renderers = (0..MAX_RENDERERS).map(|i| state.get(RENDERERS + i) as u32);
                    for pid in renderers.chain(children.iter().copied()) {
                        if queue.len() >= 6 {
                            break;
                        }
                        if children.contains(&pid) && !queue.contains(&pid) {
                            queue.push_back(pid);
                        }
                    }
                }
            } else {
                log.record("capture_budget_exhausted", json!({"captures": captures}))?;
                if crash_seen {
                    state.set(CRASH_DONE, 1);
                }
            }
        }
        if pending.is_none()
            && let Some(pid) = queue.pop_front()
        {
            if directory_dump_bytes(directory) + storage::DUMP_BYTES > storage::SESSION_DUMP_BYTES {
                queue.clear();
                log.record("capture_budget_exhausted", json!({}))?;
            } else {
                let name = format!("capture-{captures}-{pid}.dmp");
                match helper_command(DUMP_HELPER, directory, Some((pid, &name)))
                    .and_then(|mut command| command.spawn())
                {
                    Ok(mut child) => match contain_dump_worker(&child) {
                        Ok(job) => {
                            pending = Some(PendingDump {
                                child,
                                path: directory.join(name),
                                started: Instant::now(),
                                parent: pid == parent,
                                _job: job,
                            })
                        }
                        Err(error) => {
                            let _ = child.kill();
                            let _ = child.wait();
                            log.record(
                                "dump_containment_failed",
                                json!({"pid": pid, "osCode": error.raw_os_error()}),
                            )?;
                            if pid == parent && crash_seen {
                                state.set(CRASH_DONE, 1);
                            }
                        }
                    },
                    Err(error) => {
                        log.record(
                            "dump_start_failed",
                            json!({"pid": pid, "osCode": error.raw_os_error()}),
                        )?;
                        if pid == parent && crash_seen {
                            state.set(CRASH_DONE, 1);
                        }
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(200));
    }
}

fn directory_dump_bytes(path: &Path) -> u64 {
    fs::read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|e| e == "dmp"))
        .filter_map(|e| e.metadata().ok())
        .map(|m| m.len())
        .sum()
}

fn descendants(parent: u32) -> Vec<u32> {
    let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return Vec::new();
    };
    let snapshot = Handle(snapshot);
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut processes = Vec::new();
    let mut result = unsafe { Process32FirstW(snapshot.0, &mut entry) };
    while result.is_ok() {
        let length = entry
            .szExeFile
            .iter()
            .position(|c| *c == 0)
            .unwrap_or(entry.szExeFile.len());
        // Only the app's WebView processes; exclude monitor/dump workers and other browsers.
        if String::from_utf16_lossy(&entry.szExeFile[..length])
            .eq_ignore_ascii_case("msedgewebview2.exe")
        {
            processes.push((entry.th32ProcessID, entry.th32ParentProcessID));
        }
        result = unsafe { Process32NextW(snapshot.0, &mut entry) };
    }
    let mut result = Vec::new();
    for _ in 0..4 {
        let new: Vec<_> = processes
            .iter()
            .filter(|(pid, ppid)| {
                !result.contains(pid) && (*ppid == parent || result.contains(ppid))
            })
            .map(|(pid, _)| *pid)
            .collect();
        if new.is_empty() {
            break;
        }
        result.extend(new);
    }
    result
}

fn dump(path: &Path, pid: u32, state: &Mapping) -> io::Result<()> {
    let process =
        Handle(unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid) }?);
    if pid == state.get(PID) as u32
        && state.get(CREATED) != 0
        && creation_time(process.0)? != state.get(CREATED)
    {
        return Err(io::Error::other("parent PID was reused"));
    }
    let file = OpenOptions::new().write(true).create_new(true).open(path)?;
    let exception = MINIDUMP_EXCEPTION_INFORMATION {
        ThreadId: state.get(CRASH_THREAD) as u32,
        ExceptionPointers: state.get(CRASH_POINTER) as usize as *mut EXCEPTION_POINTERS,
        ClientPointers: BOOL(1),
    };
    let info = if pid == state.get(PID) as u32 && state.get(CRASH_POINTER) != 0 {
        Some(&exception as *const _)
    } else {
        None
    };
    unsafe {
        MiniDumpWriteDump(
            process.0,
            pid,
            HANDLE(file.as_raw_handle()),
            MiniDumpNormal | MiniDumpWithThreadInfo | MiniDumpWithUnloadedModules,
            info,
            None,
            None,
        )?;
    }
    file.sync_all()
}

fn prune(root: &Path) {
    // Recover sessions interrupted by an OS shutdown. A reused PID is not the previous app.
    for directory in fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
    {
        if !directory.is_dir() || directory.join("completed").exists() {
            continue;
        }
        let Ok(state) = Mapping::open(&directory.join("state.bin"), false) else {
            continue;
        };
        let process = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION,
                false,
                state.get(PID) as u32,
            )
        };
        match process {
            Ok(process) => {
                let process = Handle(process);
                match creation_time(process.0) {
                    Ok(created) if created != state.get(CREATED) => {}
                    _ => continue, // An inaccessible or still-active identity is never pruned.
                }
            }
            Err(error) if error.code().0 as u32 == 0x80070057 => {} // No process with this PID.
            Err(_) => continue,
        }
        let recovered = json!({"event": "previous_session_unfinished", "timestampMs": storage::timestamp_ms(),
            "exitStage": state.get(EXIT_STAGE), "exceptionCode": state.get(CRASH_CODE), "panic": state.get(PANIC)});
        let _ = fs::write(directory.join("recovery.json"), recovered.to_string());
        let _ = fs::write(directory.join("completed"), b"recovered");
    }
    // Only our completed sessions. Never touch manually collected evidence or active sessions.
    let mut sessions: Vec<_> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && p.join("completed").is_file())
        .collect();
    sessions.sort();
    let mut bytes: u64 = sessions.iter().map(|p| storage::directory_bytes(p)).sum();
    let mut count = sessions.len();
    for path in sessions {
        if count < 5 && bytes < 256 * 1024 * 1024 {
            break;
        }
        let size = storage::directory_bytes(&path);
        if fs::remove_dir_all(path).is_ok() {
            count -= 1;
            bytes = bytes.saturating_sub(size);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::{
        Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, WS_EX_TOOLWINDOW, WS_OVERLAPPED,
        },
        core::w,
    };

    struct Fixture {
        directory: PathBuf,
        state: Option<Mapping>,
        child: Option<Child>,
    }
    impl Fixture {
        fn new() -> Self {
            let directory = std::env::temp_dir()
                .join(format!("stoa-diagnostics-test-{}", uuid::Uuid::now_v7()));
            fs::create_dir(&directory).unwrap();
            let state = Mapping::open(&directory.join("state.bin"), true).unwrap();
            state.set(PID, u64::from(std::process::id()));
            state.set(STARTED, tick());
            state.set(
                CREATED,
                creation_time(unsafe { GetCurrentProcess() }).unwrap(),
            );
            Self {
                directory,
                state: Some(state),
                child: None,
            }
        }
        fn launch(&mut self, mode: &str) {
            self.child = Some(
                helper_command(mode, &self.directory, None)
                    .unwrap()
                    .spawn()
                    .unwrap(),
            );
        }
        fn wait(&self, event: &str) -> String {
            let deadline = Instant::now() + Duration::from_secs(25);
            loop {
                let log =
                    fs::read_to_string(self.directory.join("monitor.jsonl")).unwrap_or_default();
                if log.contains(event) {
                    return log;
                }
                assert!(Instant::now() < deadline, "missing {event}: {log}");
                thread::sleep(Duration::from_millis(100));
            }
        }
        fn assert_dump(&self) {
            let log = self.wait("dump_result");
            let events: Vec<Value> = log
                .lines()
                .map(|s| serde_json::from_str(s).unwrap())
                .collect();
            let result = events.iter().find(|v| v["event"] == "dump_result").unwrap();
            assert_eq!(result["data"]["success"], true, "{log}");
            let bytes = fs::read(
                self.directory
                    .join(result["data"]["file"].as_str().unwrap()),
            )
            .unwrap();
            assert_eq!(&bytes[..4], b"MDMP");
            // A useful dump includes a thread list with thread contexts, not just an empty header.
            let u32_at = |offset: usize| {
                u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize
            };
            let count = u32_at(8);
            let directory = u32_at(12);
            let thread_stream = (0..count)
                .map(|i| directory + i * 12)
                .find(|offset| u32_at(*offset) == 3)
                .expect("thread-list stream");
            assert!(u32_at(u32_at(thread_stream + 8)) > 0);
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            if let Some(mut child) = self.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
            self.state.take();
            let _ = fs::remove_dir_all(&self.directory);
        }
    }

    #[test]
    fn helper_entry() {
        let Ok(mode) = std::env::var("STOA_DIAGNOSTIC_TEST_MODE") else {
            return;
        };
        let directory = PathBuf::from(std::env::var_os("STOA_DIAGNOSTIC_TEST_DIRECTORY").unwrap());
        let state = Mapping::open(&directory.join("state.bin"), false).unwrap();
        match mode.as_str() {
            HELPER => monitor(&directory, &state).unwrap(),
            DUMP_HELPER => {
                let pid = std::env::var("STOA_DIAGNOSTIC_TEST_PID")
                    .unwrap()
                    .parse()
                    .unwrap();
                let file = std::env::var("STOA_DIAGNOSTIC_TEST_FILE").unwrap();
                dump(&directory.join(file), pid, &state).unwrap();
            }
            "abrupt_parent" => {
                state.set(PID, u64::from(std::process::id()));
                state.set(
                    CREATED,
                    creation_time(unsafe { GetCurrentProcess() }).unwrap(),
                );
                let _monitor = helper_command(HELPER, &directory, None)
                    .unwrap()
                    .spawn()
                    .unwrap();
                let deadline = Instant::now() + Duration::from_secs(5);
                while state.get(MONITOR_PID) == 0 && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(50));
                }
                assert_ne!(state.get(MONITOR_PID), 0);
                std::process::exit(42);
            }
            _ => panic!("unknown fixture mode"),
        }
    }

    #[test]
    fn independent_monitor_dumps_a_blocked_window_thread() {
        let mut fixture = Fixture::new();
        let (sender, receiver) = mpsc::channel();
        let (release, released) = mpsc::channel();
        let window_thread = thread::spawn(move || unsafe {
            // Hidden native test window: no WebView, user profile, server or visible app.
            let hwnd = CreateWindowExW(
                WS_EX_TOOLWINDOW,
                w!("STATIC"),
                w!("Diagnostics fixture"),
                WS_OVERLAPPED,
                0,
                0,
                100,
                100,
                None,
                None,
                None,
                None,
            )
            .unwrap();
            sender.send(hwnd.0 as usize).unwrap();
            let _ = released.recv_timeout(Duration::from_secs(25));
            DestroyWindow(hwnd).unwrap();
        });
        let hwnd = receiver.recv().unwrap();
        fixture.state.as_ref().unwrap().set(HWND_SLOT, hwnd as u64);
        fixture.state.as_ref().unwrap().set(UI_TICK, tick());
        fixture.launch(HELPER);
        fixture.assert_dump();
        assert!(fixture.wait("incident").contains("ui_hang"));
        release.send(()).unwrap();
        window_thread.join().unwrap();
    }

    #[test]
    fn crash_handshake_captures_before_releasing_the_exception_thread() {
        let mut fixture = Fixture::new();
        fixture.launch(HELPER);
        fixture.wait("monitor_ready");
        request_crash(fixture.state.as_ref().unwrap(), 0, 0xe0000001);
        assert_eq!(fixture.state.as_ref().unwrap().get(CRASH_DONE), 1);
        fixture.assert_dump();
        assert!(
            fixture
                .wait("incident")
                .contains("native_exception_or_panic")
        );
    }

    #[test]
    fn monitor_survives_and_records_abrupt_parent_exit() {
        let mut fixture = Fixture::new();
        fixture.launch("abrupt_parent");
        assert_eq!(
            fixture.child.as_mut().unwrap().wait().unwrap().code(),
            Some(42)
        );
        let log = fixture.wait("process_exit");
        let exit: Value = log
            .lines()
            .map(|s| serde_json::from_str::<Value>(s).unwrap())
            .find(|v| v["event"] == "process_exit")
            .unwrap();
        assert_eq!(exit["data"]["exitCode"], 42);
        assert_eq!(exit["data"]["cleanEventLoopExit"], false);
    }

    #[test]
    fn retention_preserves_active_sessions_and_recovers_unfinished_ones() {
        let fixture = Fixture::new();
        let active = fixture.directory.join("active");
        fs::create_dir(&active).unwrap();
        let live = Mapping::open(&active.join("state.bin"), true).unwrap();
        live.set(PID, u64::from(std::process::id()));
        live.set(
            CREATED,
            creation_time(unsafe { GetCurrentProcess() }).unwrap(),
        );
        let unfinished = fixture.directory.join("unfinished");
        fs::create_dir(&unfinished).unwrap();
        drop(Mapping::open(&unfinished.join("state.bin"), true).unwrap());
        for index in 0..5 {
            let old = fixture.directory.join(format!("old-{index}"));
            fs::create_dir(&old).unwrap();
            fs::write(old.join("completed"), b"1").unwrap();
        }
        prune(&fixture.directory);
        assert!(active.join("state.bin").exists());
        assert!(!active.join("completed").exists());
        assert!(unfinished.join("recovery.json").exists());
        assert!(!fixture.directory.join("old-0").exists());
        assert!(!fixture.directory.join("old-1").exists());
        drop(live);
    }
}
