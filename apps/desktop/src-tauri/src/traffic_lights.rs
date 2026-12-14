//! Keeps the macOS window buttons on the Web header's title line.
//!
//! Tauri's `traffic_light_position` is applied once and re-applied only when a webview-covered view
//! draws, so AppKit's own title bar layout (resize, zoom, appearance or title changes) returned the
//! buttons to the window corner. `traffic_lights.m` pins them across those relayouts instead.

use std::ffi::c_void;

/// Close button's leading edge, in points from the window's left edge. With macOS 26's 14pt
/// buttons this centers the close button 22pt in, matching the 15pt top inset.
pub const LEFT: f64 = 15.0;

/// Button center, in points from the window's top: the Tab-label line of the 40px Web header, which
/// the sidebar brand row and the compact header's first row also center on.
pub const CENTER_Y: f64 = 22.0;

unsafe extern "C" {
    fn stoa_traffic_lights_pin(window: *mut c_void, left: f64, center_y: f64);
}

pub fn pin(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let ns_window = window.ns_window()?;
    // SAFETY: setup runs on the main thread and `ns_window` is this window's live NSWindow; the pin
    // holds it weakly and is released with the window.
    unsafe { stoa_traffic_lights_pin(ns_window, LEFT, CENTER_Y) };
    Ok(())
}
