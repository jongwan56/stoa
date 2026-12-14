//! OS-wide keyboard and pointer idle time, used by the hosted Web (`systemActivityV1`) so the
//! Server suppresses mobile Push while the person is actively using this computer, even when
//! Stoa is in the background or hidden. Returns `None` while the screen or session is locked.

use tauri::WebviewWindow;

#[tauri::command]
pub fn system_idle_ms(window: WebviewWindow) -> Result<Option<u64>, String> {
    if window.label() != crate::main_window::LABEL {
        return Err("only the main window reports system activity".into());
    }
    Ok(platform::idle_ms())
}

#[cfg(any(target_os = "macos", test))]
fn seconds_to_ms(seconds: f64) -> Option<u64> {
    if !seconds.is_finite() || seconds < 0.0 {
        return None;
    }
    let ms = (seconds * 1_000.0).round();
    if !ms.is_finite() || ms < 0.0 {
        return None;
    }
    Some(if ms >= u64::MAX as f64 {
        u64::MAX
    } else {
        ms as u64
    })
}

#[cfg(target_os = "macos")]
mod platform {
    unsafe extern "C" {
        fn stoa_system_idle_seconds() -> f64;
    }

    pub(super) fn idle_ms() -> Option<u64> {
        // SAFETY: queries read-only CoreGraphics session lock state and HID idle duration.
        let seconds = unsafe { stoa_system_idle_seconds() };
        super::seconds_to_ms(seconds)
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use windows::Win32::{
        Foundation::ERROR_ACCESS_DENIED,
        System::{
            StationsAndDesktops::{
                CloseDesktop, DESKTOP_ACCESS_FLAGS, DESKTOP_CONTROL_FLAGS, OpenInputDesktop,
            },
            SystemInformation::GetTickCount,
        },
        UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
    };

    const DESKTOP_READOBJECTS: u32 = 0x0001;

    fn workstation_locked() -> bool {
        // SAFETY: read-only check for whether the active input desktop is the secure Winlogon
        // desktop (lock screen / UAC), which denies DESKTOP_READOBJECTS to normal user apps.
        unsafe {
            match OpenInputDesktop(
                DESKTOP_CONTROL_FLAGS(0),
                false,
                DESKTOP_ACCESS_FLAGS(DESKTOP_READOBJECTS),
            ) {
                Ok(desktop) => {
                    let _ = CloseDesktop(desktop);
                    false
                }
                Err(error) => error.code() == ERROR_ACCESS_DENIED.to_hresult(),
            }
        }
    }

    pub(super) fn idle_ms() -> Option<u64> {
        if workstation_locked() {
            return None;
        }
        let mut info = LASTINPUTINFO {
            cbSize: size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        // SAFETY: `info.cbSize` matches `LASTINPUTINFO` as required by Win32.
        let ok = unsafe { GetLastInputInfo(&mut info).as_bool() };
        if !ok {
            return None;
        }
        // Wrapping subtraction handles the 49.7-day 32-bit GetTickCount rollover.
        let now = unsafe { GetTickCount() };
        Some(u64::from(now.wrapping_sub(info.dwTime)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_finite_non_negative_seconds_and_rejects_locked_sentinels() {
        assert_eq!(seconds_to_ms(0.0), Some(0));
        assert_eq!(seconds_to_ms(1.25), Some(1_250));
        assert_eq!(seconds_to_ms(59.9996), Some(60_000));
        assert_eq!(seconds_to_ms(-1.0), None);
        assert_eq!(seconds_to_ms(f64::NAN), None);
        assert_eq!(seconds_to_ms(f64::INFINITY), None);
        assert_eq!(seconds_to_ms(f64::NEG_INFINITY), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn queries_macos_idle_time_without_panicking() {
        // In a locked or headless session this may return None; on a live console it returns a
        // finite millisecond count. Either is a valid non-panicking reading.
        if let Some(ms) = platform::idle_ms() {
            assert!(ms < u64::MAX);
        }
    }
}
