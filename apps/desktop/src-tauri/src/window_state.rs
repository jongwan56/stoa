//! Restores the main window's size, position, zoom and macOS full screen across launches.
//!
//! The state is written when the window is closed and when the app exits. Visibility is never part
//! of it: on macOS closing only hides the window, and the next launch still shows it. Frames are
//! kept in the space every display shares, macOS points or Windows virtual-screen pixels, and a
//! restored frame is moved and shrunk onto the display work area it overlaps most, or centered on
//! the current display when its display is gone.

use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, Monitor, PhysicalPosition, PhysicalSize,
    Position, Size, WebviewWindow,
};

const FILE_NAME: &str = "window-state.json";

/// Zoom and full-screen transitions animate through intermediate frames. A frame counts as the
/// window's own only after it has stayed this long.
const SETTLE: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Frame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Frame {
    fn is_valid(&self) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|value| value.is_finite())
            && self.width >= 1.0
            && self.height >= 1.0
    }

    fn overlap(&self, other: &Frame) -> f64 {
        let width = (self.x + self.width).min(other.x + other.width) - self.x.max(other.x);
        let height = (self.y + self.height).min(other.y + other.height) - self.y.max(other.y);
        if width > 0.0 && height > 0.0 {
            width * height
        } else {
            0.0
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SavedWindow {
    /// The frame while the window is neither zoomed, minimized nor in full screen: outer
    /// position and content size.
    pub frame: Option<Frame>,
    /// Zoomed on macOS, maximized on Windows.
    pub maximized: bool,
    /// macOS only.
    pub full_screen: bool,
}

/// Moves `frame` onto the work area it overlaps most and shrinks it to fit, or centers it on
/// `fallback` when it overlaps no work area.
pub fn fit(frame: Frame, work_areas: &[Frame], fallback: Frame) -> Frame {
    let overlapping = work_areas
        .iter()
        .map(|area| (area, frame.overlap(area)))
        .filter(|(_, overlap)| *overlap > 0.0)
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(area, _)| *area);
    let area = overlapping.unwrap_or(fallback);
    let width = frame.width.min(area.width);
    let height = frame.height.min(area.height);
    let (x, y) = if overlapping.is_some() {
        (
            frame.x.clamp(area.x, area.x + area.width - width),
            frame.y.clamp(area.y, area.y + area.height - height),
        )
    } else {
        (
            area.x + (area.width - width) / 2.0,
            area.y + (area.height - height) / 2.0,
        )
    };
    Frame {
        x,
        y,
        width,
        height,
    }
}

#[derive(Default)]
struct Tracker {
    saved: SavedWindow,
    latest: Option<(Frame, Instant)>,
    settled: Option<Frame>,
    expanded: bool,
}

impl Tracker {
    fn observe(&mut self, now: Instant, frame: Frame, maximized: bool, full_screen: bool) {
        if let Some((latest, since)) = self.latest
            && now.saturating_duration_since(since) >= SETTLE
        {
            self.settled = Some(latest);
        }
        let expanded = maximized || full_screen;
        if expanded {
            if !self.expanded {
                // Frames after the last settled one were steps of this zoom or full-screen
                // animation, not a size the user chose.
                self.saved.frame = self.settled.or(self.saved.frame);
                self.latest = None;
            }
        } else if self.latest.is_none_or(|(latest, _)| latest != frame) {
            self.latest = Some((frame, now));
            self.saved.frame = Some(frame);
        }
        self.expanded = expanded;
        self.saved.maximized = maximized;
        self.saved.full_screen = full_screen;
    }
}

pub struct WindowState {
    path: Option<PathBuf>,
    tracker: Mutex<Tracker>,
}

impl WindowState {
    /// Reads the saved state; a missing or unreadable file means a first launch.
    pub fn load(app: &AppHandle) -> Self {
        let path = app
            .path()
            .app_config_dir()
            .ok()
            .map(|directory| directory.join(FILE_NAME));
        let saved = path
            .as_ref()
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|bytes| serde_json::from_slice::<SavedWindow>(&bytes).ok())
            .unwrap_or_default();
        Self {
            path,
            tracker: Mutex::new(Tracker {
                saved,
                ..Tracker::default()
            }),
        }
    }

    pub fn saved(&self) -> SavedWindow {
        self.lock().saved.clone()
    }

    /// Records the window's frame, zoom and full screen. A hidden or minimized window keeps the
    /// state it had when last shown.
    pub fn observe(&self, window: &WebviewWindow) {
        if let Ok(Some((frame, maximized, full_screen))) = current(window) {
            self.lock()
                .observe(Instant::now(), frame, maximized, full_screen);
        }
    }

    pub fn save(&self) {
        let Some(path) = &self.path else {
            return;
        };
        let saved = self.saved();
        let result = (|| -> std::io::Result<()> {
            if let Some(directory) = path.parent() {
                std::fs::create_dir_all(directory)?;
            }
            // Replace the file whole, so a crash mid-write cannot leave half a state behind.
            let partial = path.with_extension("json.partial");
            std::fs::write(&partial, serde_json::to_vec_pretty(&saved)?)?;
            std::fs::rename(&partial, path)
        })();
        if let Err(error) = result {
            eprintln!("Window state not saved: {error}");
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Tracker> {
        self.tracker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Applies the saved frame and zoom to the hidden window before it is first shown. Full screen is
/// entered after showing.
pub fn restore(window: &WebviewWindow, saved: &SavedWindow) -> tauri::Result<()> {
    if let Some(frame) = saved.frame.filter(Frame::is_valid)
        && let Some(frame) = placement(window, frame)?
    {
        let (position, size) = if cfg!(target_os = "macos") {
            (
                Position::Logical(LogicalPosition::new(frame.x, frame.y)),
                Size::Logical(LogicalSize::new(frame.width, frame.height)),
            )
        } else {
            (
                Position::Physical(PhysicalPosition::new(
                    frame.x.round() as i32,
                    frame.y.round() as i32,
                )),
                Size::Physical(PhysicalSize::new(
                    frame.width.round() as u32,
                    frame.height.round() as u32,
                )),
            )
        };
        // Position first: moving onto a display with another scale changes the size on Windows.
        window.set_position(position)?;
        window.set_size(size)?;
    }
    if saved.maximized {
        #[cfg(target_os = "macos")]
        crate::main_window::macos::zoom(window)?;
        #[cfg(not(target_os = "macos"))]
        window.maximize()?;
    }
    Ok(())
}

/// macOS keeps window and display frames in points shared by every display, Windows in physical
/// pixels of the virtual screen; Tauri reports both multiplied by the relevant scale factor.
fn window_space_scale(scale_factor: f64) -> f64 {
    if cfg!(target_os = "macos") {
        scale_factor
    } else {
        1.0
    }
}

fn current(window: &WebviewWindow) -> tauri::Result<Option<(Frame, bool, bool)>> {
    if !window.is_visible()? || window.is_minimized()? {
        return Ok(None);
    }
    let scale = window_space_scale(window.scale_factor()?);
    let position = window.outer_position()?;
    let size = window.inner_size()?;
    let frame = Frame {
        x: f64::from(position.x) / scale,
        y: f64::from(position.y) / scale,
        width: f64::from(size.width) / scale,
        height: f64::from(size.height) / scale,
    };
    let full_screen = cfg!(target_os = "macos") && window.is_fullscreen()?;
    Ok(Some((frame, window.is_maximized()?, full_screen)))
}

fn work_area(monitor: &Monitor) -> Frame {
    let scale = window_space_scale(monitor.scale_factor());
    let area = monitor.work_area();
    Frame {
        x: f64::from(area.position.x) / scale,
        y: f64::from(area.position.y) / scale,
        width: f64::from(area.size.width) / scale,
        height: f64::from(area.size.height) / scale,
    }
}

fn placement(window: &WebviewWindow, frame: Frame) -> tauri::Result<Option<Frame>> {
    let work_areas: Vec<Frame> = window.available_monitors()?.iter().map(work_area).collect();
    let fallback = match window.current_monitor()? {
        Some(monitor) => Some(work_area(&monitor)),
        None => window.primary_monitor()?.map(|monitor| work_area(&monitor)),
    };
    let Some(fallback) = fallback.or_else(|| work_areas.first().copied()) else {
        return Ok(None);
    };
    // Fit the whole window: on Windows its outer frame adds invisible resize borders.
    let scale = window_space_scale(window.scale_factor()?);
    let (outer, inner) = (window.outer_size()?, window.inner_size()?);
    let border_width = f64::from(outer.width.saturating_sub(inner.width)) / scale;
    let border_height = f64::from(outer.height.saturating_sub(inner.height)) / scale;
    let fitted = fit(
        Frame {
            width: frame.width + border_width,
            height: frame.height + border_height,
            ..frame
        },
        &work_areas,
        fallback,
    );
    Ok(Some(Frame {
        width: fitted.width - border_width,
        height: fitted.height - border_height,
        ..fitted
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(x: f64, y: f64, width: f64, height: f64) -> Frame {
        Frame {
            x,
            y,
            width,
            height,
        }
    }

    const MAIN: Frame = Frame {
        x: 0.0,
        y: 25.0,
        width: 1512.0,
        height: 920.0,
    };
    const RIGHT: Frame = Frame {
        x: 1512.0,
        y: 0.0,
        width: 2560.0,
        height: 1415.0,
    };

    #[test]
    fn keeps_a_frame_that_fits_its_display() {
        let window = frame(100.0, 80.0, 1280.0, 820.0);
        assert_eq!(fit(window, &[MAIN, RIGHT], MAIN), window);
        let window = frame(2000.0, 300.0, 1280.0, 820.0);
        assert_eq!(fit(window, &[MAIN, RIGHT], MAIN), window);
    }

    #[test]
    fn moves_a_partly_hidden_frame_onto_the_display_it_overlaps_most() {
        // Mostly on the right display, hanging off its bottom edge.
        assert_eq!(
            fit(frame(1400.0, 1000.0, 1280.0, 820.0), &[MAIN, RIGHT], MAIN),
            frame(1512.0, 595.0, 1280.0, 820.0)
        );
        // Under the menu bar of the main display.
        assert_eq!(
            fit(frame(40.0, 0.0, 1280.0, 820.0), &[MAIN, RIGHT], MAIN),
            frame(40.0, 25.0, 1280.0, 820.0)
        );
    }

    #[test]
    fn shrinks_a_frame_larger_than_its_display() {
        assert_eq!(
            fit(frame(-50.0, 0.0, 2000.0, 1200.0), &[MAIN], MAIN),
            frame(0.0, 25.0, 1512.0, 920.0)
        );
    }

    #[test]
    fn centers_a_frame_from_a_disconnected_display_on_the_fallback() {
        assert_eq!(
            fit(frame(5000.0, 200.0, 1280.0, 820.0), &[MAIN], MAIN),
            frame(116.0, 75.0, 1280.0, 820.0)
        );
    }

    #[test]
    fn rejects_frames_that_cannot_be_applied() {
        assert!(frame(0.0, 0.0, 1280.0, 820.0).is_valid());
        assert!(!frame(0.0, 0.0, 0.0, 820.0).is_valid());
        assert!(!frame(0.0, 0.0, -10.0, 820.0).is_valid());
        assert!(!frame(f64::NAN, 0.0, 1280.0, 820.0).is_valid());
        assert!(!frame(0.0, f64::INFINITY, 1280.0, 820.0).is_valid());
    }

    #[test]
    fn zoom_keeps_the_frame_from_before_its_animation() {
        let start = Instant::now();
        let at = |milliseconds| start + Duration::from_millis(milliseconds);
        let normal = frame(100.0, 100.0, 1280.0, 820.0);
        let mut tracker = Tracker::default();
        tracker.observe(at(0), normal, false, false);
        // The zoom animation reports growing frames before the window counts as zoomed.
        tracker.observe(at(2_000), frame(80.0, 80.0, 1350.0, 860.0), false, false);
        tracker.observe(at(2_016), frame(40.0, 50.0, 1450.0, 900.0), false, false);
        tracker.observe(at(2_032), MAIN, true, false);
        assert_eq!(
            tracker.saved,
            SavedWindow {
                frame: Some(normal),
                maximized: true,
                full_screen: false,
            }
        );
        // Leaving the zoom records the restored frame again.
        let moved = frame(200.0, 120.0, 1280.0, 820.0);
        tracker.observe(at(5_000), moved, false, false);
        assert_eq!(tracker.saved.frame, Some(moved));
        assert!(!tracker.saved.maximized);
    }

    #[test]
    fn full_screen_keeps_the_frame_the_window_had_before() {
        let start = Instant::now();
        let normal = frame(10.0, 40.0, 1000.0, 700.0);
        let mut tracker = Tracker::default();
        tracker.observe(start, normal, false, false);
        tracker.observe(start + Duration::from_secs(3), MAIN, false, true);
        assert_eq!(tracker.saved.frame, Some(normal));
        assert!(tracker.saved.full_screen);
    }

    #[test]
    fn a_window_restored_zoomed_keeps_its_saved_frame() {
        let saved = frame(100.0, 100.0, 1280.0, 820.0);
        let mut tracker = Tracker {
            saved: SavedWindow {
                frame: Some(saved),
                maximized: true,
                full_screen: false,
            },
            ..Tracker::default()
        };
        tracker.observe(Instant::now(), MAIN, true, false);
        assert_eq!(tracker.saved.frame, Some(saved));
    }

    #[test]
    fn saved_state_ignores_unknown_and_missing_fields() {
        let saved: SavedWindow =
            serde_json::from_str(r#"{"maximized":true,"visible":false}"#).unwrap();
        assert_eq!(
            saved,
            SavedWindow {
                frame: None,
                maximized: true,
                full_screen: false,
            }
        );
        let json = serde_json::to_value(SavedWindow::default()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "frame": null, "maximized": false, "fullScreen": false })
        );
    }
}
