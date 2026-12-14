//! Observe OS sleep without changing power preferences or vetoing sleep.
use std::sync::{Arc, Mutex, mpsc};
use tokio::sync::watch;
#[derive(Clone, Debug, Default)]
pub struct Change {
    pub sleeping: bool,
    ack: Arc<Mutex<Option<mpsc::SyncSender<()>>>>,
}
impl Change {
    #[cfg(all(test, unix))]
    pub(crate) fn sleeping() -> Self {
        Self {
            sleeping: true,
            ..Self::default()
        }
    }
    pub fn acknowledge(&self) {
        if let Some(sender) = self.ack.lock().expect("power ack lock").take() {
            let _ = sender.try_send(());
        }
    }
}
pub struct Monitor {
    pub receiver: watch::Receiver<Change>,
    _sender: watch::Sender<Change>,
    /// Keeps the sleep notification registration alive.
    #[cfg(target_os = "macos")]
    _observer: Option<macos::Observer>,
}
impl Monitor {
    pub fn new() -> Self {
        let (sender, receiver) = watch::channel(Change::default());
        #[cfg(target_os = "macos")]
        let observer = macos::Observer::start(sender.clone());
        Self {
            receiver,
            _sender: sender,
            #[cfg(target_os = "macos")]
            _observer: observer,
        }
    }
}
#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::{
        ffi::c_void,
        ptr,
        sync::atomic::{AtomicBool, Ordering},
        thread,
        time::Duration,
    };
    #[link(name = "IOKit", kind = "framework")]
    unsafe extern "C" {
        fn IORegisterForSystemPower(
            refcon: *mut c_void,
            port: *mut *mut c_void,
            callback: unsafe extern "C" fn(*mut c_void, u32, u32, *mut c_void),
            notifier: *mut u32,
        ) -> u32;
        fn IONotificationPortGetRunLoopSource(port: *mut c_void) -> *mut c_void;
        fn IONotificationPortDestroy(port: *mut c_void);
        fn IODeregisterForSystemPower(notifier: *mut u32) -> i32;
        fn IOServiceClose(connect: u32) -> i32;
        fn IOAllowPowerChange(connect: u32, notification: isize) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFRunLoopDefaultMode: *const c_void;
        fn CFRunLoopGetCurrent() -> *mut c_void;
        fn CFRunLoopAddSource(loop_: *mut c_void, source: *mut c_void, mode: *const c_void);
        fn CFRunLoopRunInMode(mode: *const c_void, seconds: f64, return_after_source: bool) -> i32;
    }
    struct Context {
        sender: watch::Sender<Change>,
        connection: u32,
    }
    unsafe extern "C" fn callback(
        context: *mut c_void,
        _service: u32,
        kind: u32,
        argument: *mut c_void,
    ) {
        let context = unsafe { &*(context as *const Context) };
        match kind {
            0xe0000280 => {
                // kIOMessageSystemWillSleep
                let (send, receive) = mpsc::sync_channel(1);
                context.sender.send_replace(Change {
                    sleeping: true,
                    ack: Arc::new(Mutex::new(Some(send))),
                });
                // Give the control loop a bounded chance to send the sleep notice. Never veto sleep.
                let _ = receive.recv_timeout(Duration::from_millis(200));
                unsafe {
                    IOAllowPowerChange(context.connection, argument as isize);
                }
            }
            0xe0000270 => unsafe {
                IOAllowPowerChange(context.connection, argument as isize);
            }, // CanSystemSleep
            0xe0000300 => {
                context.sender.send_replace(Change::default());
            } // HasPoweredOn
            _ => {}
        }
    }
    pub struct Observer {
        stop: Arc<AtomicBool>,
        thread: Option<thread::JoinHandle<()>>,
    }
    impl Observer {
        pub fn start(sender: watch::Sender<Change>) -> Option<Self> {
            let stop = Arc::new(AtomicBool::new(false));
            let stopping = stop.clone();
            let (ready, result) = mpsc::sync_channel(1);
            let thread = thread::Builder::new()
                .name("stoa-power".into())
                .spawn(move || unsafe {
                    let mut context = Box::new(Context {
                        sender,
                        connection: 0,
                    });
                    let mut port = ptr::null_mut();
                    let mut notifier = 0;
                    context.connection = IORegisterForSystemPower(
                        (&mut *context as *mut Context).cast(),
                        &mut port,
                        callback,
                        &mut notifier,
                    );
                    if context.connection == 0 {
                        let _ = ready.send(false);
                        return;
                    }
                    let source = IONotificationPortGetRunLoopSource(port);
                    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopDefaultMode);
                    let _ = ready.send(true);
                    while !stopping.load(Ordering::Relaxed) {
                        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.2, true);
                    }
                    IODeregisterForSystemPower(&mut notifier);
                    IONotificationPortDestroy(port);
                    IOServiceClose(context.connection);
                })
                .ok()?;
            if !result.recv().unwrap_or(false) {
                let _ = thread.join();
                return None;
            }
            Some(Self {
                stop,
                thread: Some(thread),
            })
        }
    }
    impl Drop for Observer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sleep_acknowledgement_is_bounded_and_only_sent_once() {
        let (send, receive) = mpsc::sync_channel(1);
        let change = Change {
            sleeping: true,
            ack: Arc::new(Mutex::new(Some(send))),
        };
        change.acknowledge();
        change.acknowledge();
        assert!(receive.try_recv().is_ok());
        assert!(receive.try_recv().is_err());
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn registers_and_releases_the_native_observer_without_changing_power_state() {
        let monitor = Monitor::new();
        assert!(monitor._observer.is_some());
        assert!(!monitor.receiver.borrow().sleeping);
    }
}
