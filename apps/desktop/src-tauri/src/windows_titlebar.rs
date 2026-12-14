//! Native Win32 caption controls overlaid above WebView2 on Windows.
//!
//! Keeps minimize, maximize/restore and close out of the DOM while returning `HTMAXBUTTON` on the
//! maximize region so Windows 11 shows its native Snap Layout flyout without depending on the
//! Windows App SDK runtime.

const BUTTON_WIDTH_LOGICAL: u32 = 46;
const CAPTION_HEIGHT_LOGICAL: u32 = 32;
const BUTTON_COUNT: u32 = 3;
const GLYPH_EDGE_GAMMA: f32 = 2.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(usize)]
enum CaptionButton {
    Minimize = 0,
    Maximize = 1,
    Close = 2,
}

impl CaptionButton {
    const ALL: [Self; 3] = [Self::Minimize, Self::Maximize, Self::Close];

    fn index(self) -> usize {
        self as usize
    }
}

fn scale_px(logical: u32, dpi: u32) -> i32 {
    ((u64::from(logical) * u64::from(dpi.max(96)) + 48) / 96) as i32
}

fn logical_ceil(physical: i32, scale_factor: f64) -> i32 {
    if scale_factor.is_finite() && scale_factor > 0.0 {
        (f64::from(physical) / scale_factor).ceil() as i32
    } else {
        physical
    }
}

fn calibrated_coverage(coverage: u8) -> u8 {
    if coverage < u8::MAX {
        ((f32::from(coverage) / 255.0).powf(GLYPH_EDGE_GAMMA) * 255.0).round() as u8
    } else {
        coverage
    }
}

fn approach(value: &mut f32, target: f32, step: f32) -> bool {
    let delta = target - *value;
    if delta.abs() <= step {
        *value = target;
        false
    } else {
        *value += step.copysign(delta);
        true
    }
}

fn button_for_offset(x: i32, y: i32, width: i32, height: i32) -> Option<CaptionButton> {
    if width <= 0 || height <= 0 || x < 0 || x >= width || y < 0 || y >= height {
        return None;
    }
    match x * BUTTON_COUNT as i32 / width {
        0 => Some(CaptionButton::Minimize),
        1 => Some(CaptionButton::Maximize),
        _ => Some(CaptionButton::Close),
    }
}

struct Canvas<'a> {
    pixels: &'a mut [u8],
    width: i32,
    height: i32,
}

impl Canvas<'_> {
    fn fill(&mut self, x: i32, y: i32, width: i32, height: i32, color: [u8; 4]) {
        for py in y.max(0)..(y + height).min(self.height) {
            for px in x.max(0)..(x + width).min(self.width) {
                self.blend(px, py, color, 1.0);
            }
        }
    }

    fn glyph(&mut self, x: i32, glyph_width: i32, mask: &[u8], color: [u8; 4]) {
        for py in 0..self.height {
            for px in 0..glyph_width {
                let coverage = f32::from(mask[(py * glyph_width + px) as usize]) / 255.0;
                if coverage > 0.0 {
                    self.blend(x + px, py, color, coverage);
                }
            }
        }
    }

    fn draw_fallback_glyph(
        &mut self,
        x: i32,
        width: i32,
        button: CaptionButton,
        maximized: bool,
        dpi: u32,
        color: [u8; 4],
    ) {
        let size = scale_px(10, dpi).max(8);
        let stroke = scale_px(1, dpi).max(1);
        let left = x + (width - size) / 2;
        let top = (self.height - size) / 2;
        match button {
            CaptionButton::Minimize => {
                self.fill(left, top + size / 2, size, stroke, color);
            }
            CaptionButton::Maximize if maximized => {
                let box_size = (size * 4 / 5).max(stroke * 3);
                let offset = size - box_size;
                // Back square (top-right)
                self.fill(left + offset, top, box_size, stroke, color);
                self.fill(left + size - stroke, top, stroke, box_size, color);
                // Front square (bottom-left)
                self.stroke_rect(left, top + offset, box_size, box_size, stroke, color);
            }
            CaptionButton::Maximize => {
                self.stroke_rect(left, top, size, size, stroke, color);
            }
            CaptionButton::Close => {
                for step in 0..size {
                    self.fill(left + step, top + step, stroke, stroke, color);
                    self.fill(
                        left + size - stroke - step,
                        top + step,
                        stroke,
                        stroke,
                        color,
                    );
                }
            }
        }
    }

    fn stroke_rect(&mut self, x: i32, y: i32, w: i32, h: i32, stroke: i32, color: [u8; 4]) {
        self.fill(x, y, w, stroke, color);
        self.fill(x, y + h - stroke, w, stroke, color);
        self.fill(x, y + stroke, stroke, (h - stroke * 2).max(0), color);
        self.fill(
            x + w - stroke,
            y + stroke,
            stroke,
            (h - stroke * 2).max(0),
            color,
        );
    }

    /// Porter-Duff source-over into premultiplied BGRA (required by `UpdateLayeredWindow`).
    fn blend(&mut self, x: i32, y: i32, color: [u8; 4], coverage: f32) {
        if x < 0 || x >= self.width || y < 0 || y >= self.height {
            return;
        }
        let index = ((y * self.width + x) * 4) as usize;
        let alpha = (f32::from(color[3]) * coverage).round().clamp(0.0, 255.0) as u16;
        if alpha == 0 {
            return;
        }
        let inverse = 255 - alpha;
        let out_alpha = (alpha + u16::from(self.pixels[index + 3]) * inverse / 255).min(255);
        for (channel, value) in color[..3].iter().copied().enumerate() {
            let source = u16::from(value) * alpha / 255;
            let destination = u16::from(self.pixels[index + 2 - channel]) * inverse / 255;
            self.pixels[index + 2 - channel] = (source + destination).min(out_alpha) as u8;
        }
        self.pixels[index + 3] = out_alpha as u8;
    }
}

#[cfg(target_os = "windows")]
mod imp {
    use std::{
        collections::HashMap,
        ffi::c_void,
        mem::size_of,
        sync::{
            Arc, Mutex, OnceLock,
            atomic::{AtomicUsize, Ordering},
        },
        time::Instant,
    };

    use tauri::{Theme, WebviewWindow};
    use windows::{
        Win32::{
            Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM},
            Graphics::{
                Dwm::{
                    DWM_WINDOW_CORNER_PREFERENCE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
                    DwmSetWindowAttribute,
                },
                Gdi::{
                    AC_SRC_ALPHA, AC_SRC_OVER, ANTIALIASED_QUALITY, BI_RGB, BITMAPINFO,
                    BITMAPINFOHEADER, BLENDFUNCTION, BeginPaint, CLIP_DEFAULT_PRECIS,
                    CreateCompatibleDC, CreateDIBSection, CreateFontW, DEFAULT_CHARSET,
                    DEFAULT_PITCH, DIB_RGB_COLORS, DT_CENTER, DT_NOPREFIX, DT_SINGLELINE,
                    DT_VCENTER, DeleteDC, DeleteObject, DrawTextW, EndPaint, FW_NORMAL,
                    GetTextFaceW, HBRUSH, HDC, HFONT, HGDIOBJ, OPAQUE, OUT_DEFAULT_PRECIS,
                    PAINTSTRUCT, SelectObject, SetBkColor, SetBkMode, SetTextColor,
                },
            },
            System::LibraryLoader::GetModuleHandleW,
            UI::{
                HiDpi::GetDpiForWindow,
                Input::KeyboardAndMouse::{
                    TME_LEAVE, TME_NONCLIENT, TRACKMOUSEEVENT, TrackMouseEvent,
                },
                Shell::{
                    DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass,
                },
                WindowsAndMessaging::{
                    CS_HREDRAW, CS_VREDRAW, CreateWindowExW, DefWindowProcW, DestroyWindow,
                    EnableMenuItem, GWL_STYLE, GetClientRect, GetForegroundWindow, GetMenuState,
                    GetParent, GetSystemMenu, GetWindowLongW, GetWindowRect, HTCLOSE, HTMAXBUTTON,
                    HTMINBUTTON, HTNOWHERE, HTTRANSPARENT, HWND_TOP, IDC_ARROW, IsZoomed,
                    KillTimer, LoadCursorW, MF_BYCOMMAND, MF_DISABLED, MF_ENABLED, MF_GRAYED,
                    PostMessageW, RegisterClassExW, SC_CLOSE, SC_MAXIMIZE, SC_MINIMIZE, SC_MOVE,
                    SC_RESTORE, SC_SIZE, SW_HIDE, SWP_NOACTIVATE, SWP_SHOWWINDOW, SetCursor,
                    SetTimer, SetWindowPos, ShowWindow, TPM_RETURNCMD, TPM_RIGHTBUTTON,
                    TrackPopupMenu, ULW_ALPHA, UpdateLayeredWindow, WA_INACTIVE, WINDOW_EX_STYLE,
                    WM_ACTIVATE, WM_DPICHANGED, WM_ERASEBKGND, WM_NCDESTROY, WM_NCHITTEST,
                    WM_NCLBUTTONDBLCLK, WM_NCLBUTTONDOWN, WM_NCLBUTTONUP, WM_NCMOUSELEAVE,
                    WM_NCMOUSEMOVE, WM_NCRBUTTONUP, WM_PAINT, WM_SETCURSOR, WM_SETTINGCHANGE,
                    WM_SIZE, WM_STYLECHANGED, WM_SYSCOMMAND, WM_THEMECHANGED, WM_TIMER,
                    WM_WINDOWPOSCHANGED, WNDCLASSEXW, WS_CAPTION, WS_CHILD, WS_CLIPSIBLINGS,
                    WS_EX_LAYERED, WS_EX_TRANSPARENT, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_VISIBLE,
                },
            },
        },
        core::{PCWSTR, w},
    };

    use super::{
        BUTTON_COUNT, BUTTON_WIDTH_LOGICAL, CAPTION_HEIGHT_LOGICAL, Canvas, CaptionButton,
        approach, button_for_offset, calibrated_coverage, logical_ceil, scale_px,
    };
    use crate::platform::WindowChromeEnvironment;

    const SUBCLASS_ID: usize = 0x7374_7263;
    const ANIMATION_TIMER_ID: usize = 0x7374_7261;
    const ANIMATION_INTERVAL_MS: u32 = 16;
    const BACKGROUND_TRANSITION_MS: f32 = 120.0;
    const COLOR_TRANSITION_MS: f32 = 80.0;
    const GLYPH_SIZE_LOGICAL: u32 = 10;
    const CLASS_NAME: PCWSTR = w!("StoaCaptionControls");

    static INPUT_HWND: AtomicUsize = AtomicUsize::new(0);
    static VISUAL_HWND: AtomicUsize = AtomicUsize::new(0);
    static GLYPH_MASKS: OnceLock<Mutex<GlyphMaskCache>> = OnceLock::new();

    type GlyphMask = Arc<[u8]>;
    type GlyphMaskCache = HashMap<GlyphMaskKey, Option<GlyphMask>>;

    #[derive(Clone, Copy, PartialEq, Eq, Hash)]
    struct GlyphMaskKey {
        width: i32,
        height: i32,
        dpi: u32,
        glyph: char,
    }

    #[derive(Clone, Copy)]
    struct Geometry {
        dpi: u32,
        x: i32,
        width: i32,
        height: i32,
    }

    #[derive(Clone, Copy)]
    struct CaptionState {
        visual: HWND,
        input: HWND,
        dark: bool,
        active: bool,
        hovering: Option<CaptionButton>,
        pressing: Option<CaptionButton>,
        background_progress: [f32; 3],
        color_progress: [f32; 3],
        last_animation_tick: Instant,
    }

    pub struct WindowsTitlebarRuntime {
        parent: isize,
    }

    impl WindowsTitlebarRuntime {
        pub fn environment(&self, scale_factor: f64) -> WindowChromeEnvironment {
            let parent = HWND(self.parent as *mut c_void);
            let dpi = unsafe { GetDpiForWindow(parent) };
            let dpi = if dpi == 0 {
                (scale_factor * 96.0).round() as u32
            } else {
                dpi
            };
            let physical_width = scale_px(BUTTON_WIDTH_LOGICAL, dpi).max(1) * BUTTON_COUNT as i32;
            let physical_height = scale_px(CAPTION_HEIGHT_LOGICAL, dpi).max(1);
            WindowChromeEnvironment {
                kind: "systemOverlay",
                left_inset: 0,
                right_inset: logical_ceil(physical_width, scale_factor),
                height: logical_ceil(physical_height, scale_factor),
            }
        }

        pub fn set_theme(&self, theme: Theme) {
            let parent = HWND(self.parent as *mut c_void);
            unsafe {
                if let Some(state) = caption_state(parent) {
                    (*state).dark = matches!(theme, Theme::Dark);
                    let _ = repaint(parent);
                }
            }
        }
    }

    /// Returns whether `hwnd` belongs to the native caption controls overlay so the diagnostics
    /// hook counts only WebView input.
    pub fn is_caption_hwnd(hwnd: HWND) -> bool {
        let raw = hwnd.0 as usize;
        raw != 0
            && (raw == INPUT_HWND.load(Ordering::Relaxed)
                || raw == VISUAL_HWND.load(Ordering::Relaxed))
    }

    pub fn install(
        window: &WebviewWindow,
    ) -> Result<WindowsTitlebarRuntime, Box<dyn std::error::Error>> {
        let raw_hwnd = window.hwnd().map_err(|e| format!("read HWND: {e}"))?;
        let parent = HWND(raw_hwnd.0);
        let dark = matches!(window.theme().unwrap_or(Theme::Light), Theme::Dark);

        unsafe {
            apply_rounded_corners(parent);
            register_class()?;
            install_hwnd(parent, dark)?;
        }

        Ok(WindowsTitlebarRuntime {
            parent: parent.0 as isize,
        })
    }

    unsafe fn apply_rounded_corners(hwnd: HWND) {
        let preference: DWM_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND;
        // Fails harmlessly on Windows 10, where windows stay square.
        let _ = unsafe {
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&raw const preference).cast(),
                size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
            )
        };
    }

    unsafe fn module_instance() -> HINSTANCE {
        unsafe { GetModuleHandleW(PCWSTR::null()) }
            .map(HINSTANCE::from)
            .unwrap_or_default()
    }

    unsafe fn register_class() -> Result<(), Box<dyn std::error::Error>> {
        let cursor = unsafe { LoadCursorW(None, IDC_ARROW) }.unwrap_or_default();
        let class = WNDCLASSEXW {
            cbSize: size_of::<WNDCLASSEXW>() as u32,
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(controls_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: unsafe { module_instance() },
            hIcon: Default::default(),
            hCursor: cursor,
            hbrBackground: HBRUSH::default(),
            lpszMenuName: PCWSTR::null(),
            lpszClassName: CLASS_NAME,
            hIconSm: Default::default(),
        };
        if unsafe { RegisterClassExW(&class) } == 0 {
            let error = std::io::Error::last_os_error();
            // ERROR_CLASS_ALREADY_EXISTS (1410) is expected if already registered.
            if error.raw_os_error() != Some(1410) {
                return Err(format!("RegisterClassExW failed: {error}").into());
            }
        }
        Ok(())
    }

    unsafe fn install_hwnd(parent: HWND, dark: bool) -> Result<(), Box<dyn std::error::Error>> {
        if unsafe { caption_state(parent) }.is_some() {
            return Ok(());
        }
        let instance = unsafe { module_instance() };
        let input = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE(0),
                CLASS_NAME,
                CLASS_NAME,
                WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS,
                0,
                0,
                0,
                0,
                Some(parent),
                None,
                Some(instance),
                None,
            )
        }
        .map_err(|e| format!("create caption input window: {e}"))?;

        let visual = match unsafe {
            CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TRANSPARENT,
                CLASS_NAME,
                CLASS_NAME,
                WS_CHILD | WS_CLIPSIBLINGS,
                0,
                0,
                0,
                0,
                Some(parent),
                None,
                Some(instance),
                None,
            )
        } {
            Ok(hwnd) => hwnd,
            Err(error) => {
                let _ = unsafe { DestroyWindow(input) };
                return Err(format!("create caption visual window: {error}").into());
            }
        };

        let state = Box::into_raw(Box::new(CaptionState {
            visual,
            input,
            dark,
            active: unsafe { GetForegroundWindow() == parent },
            hovering: None,
            pressing: None,
            background_progress: [0.0; 3],
            color_progress: [0.0; 3],
            last_animation_tick: Instant::now(),
        }));

        if !unsafe {
            SetWindowSubclass(
                parent,
                Some(parent_subclass_proc),
                SUBCLASS_ID,
                state as usize,
            )
        }
        .as_bool()
        {
            unsafe {
                drop(Box::from_raw(state));
                let _ = DestroyWindow(visual);
                let _ = DestroyWindow(input);
            }
            return Err("SetWindowSubclass failed for caption overlay".into());
        }

        INPUT_HWND.store(input.0 as usize, Ordering::Relaxed);
        VISUAL_HWND.store(visual.0 as usize, Ordering::Relaxed);

        unsafe { update_position(parent) };
        if let Err(error) = unsafe { repaint(parent) } {
            // Roll back cleanly so main.rs restores standard decorations.
            clear_caption_hwnds(input, visual);
            unsafe {
                let _ = RemoveWindowSubclass(parent, Some(parent_subclass_proc), SUBCLASS_ID);
                drop(Box::from_raw(state));
                let _ = DestroyWindow(visual);
                let _ = DestroyWindow(input);
            }
            return Err(error);
        }
        Ok(())
    }

    fn clear_caption_hwnds(input: HWND, visual: HWND) {
        let _ =
            INPUT_HWND.compare_exchange(input.0 as usize, 0, Ordering::Relaxed, Ordering::Relaxed);
        let _ = VISUAL_HWND.compare_exchange(
            visual.0 as usize,
            0,
            Ordering::Relaxed,
            Ordering::Relaxed,
        );
    }

    unsafe fn caption_state(parent: HWND) -> Option<*mut CaptionState> {
        let mut data = 0usize;
        if unsafe {
            GetWindowSubclass(
                parent,
                Some(parent_subclass_proc),
                SUBCLASS_ID,
                Some(&mut data),
            )
        }
        .as_bool()
            && data != 0
        {
            Some(data as *mut CaptionState)
        } else {
            None
        }
    }

    unsafe fn has_caption_style(hwnd: HWND) -> bool {
        let style = unsafe { GetWindowLongW(hwnd, GWL_STYLE) } as u32;
        style & WS_CAPTION.0 == WS_CAPTION.0
    }

    unsafe fn geometry(parent: HWND) -> Option<Geometry> {
        let mut client = RECT::default();
        if unsafe { GetClientRect(parent, &mut client) }.is_err()
            || client.right <= 0
            || client.bottom <= 0
        {
            return None;
        }
        let dpi = unsafe { GetDpiForWindow(parent) }.max(96);
        let width = scale_px(BUTTON_WIDTH_LOGICAL, dpi).max(1) * BUTTON_COUNT as i32;
        let height = scale_px(CAPTION_HEIGHT_LOGICAL, dpi).max(1);
        Some(Geometry {
            dpi,
            x: (client.right - width).max(0),
            width,
            height,
        })
    }

    unsafe fn update_position(parent: HWND) {
        let Some(state) = (unsafe { caption_state(parent) }).map(|ptr| unsafe { *ptr }) else {
            return;
        };
        if !unsafe { has_caption_style(parent) } {
            let _ = unsafe { ShowWindow(state.input, SW_HIDE) };
            let _ = unsafe { ShowWindow(state.visual, SW_HIDE) };
            return;
        }
        let Some(geom) = (unsafe { geometry(parent) }) else {
            return;
        };
        // Raise `input` first, then `visual` on top (click-through via WS_EX_TRANSPARENT), keeping
        // both above the WebView2 child HWND.
        for child in [state.input, state.visual] {
            let _ = unsafe {
                SetWindowPos(
                    child,
                    Some(HWND_TOP),
                    geom.x,
                    0,
                    geom.width,
                    geom.height,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                )
            };
        }
    }

    unsafe fn repaint(parent: HWND) -> Result<(), Box<dyn std::error::Error>> {
        let Some(state) = (unsafe { caption_state(parent) }).map(|ptr| unsafe { *ptr }) else {
            return Ok(());
        };
        if !unsafe { has_caption_style(parent) } {
            let _ = unsafe { ShowWindow(state.input, SW_HIDE) };
            let _ = unsafe { ShowWindow(state.visual, SW_HIDE) };
            return Ok(());
        }
        let Some(geom) = (unsafe { geometry(parent) }) else {
            return Ok(());
        };
        let mut pixels = vec![0u8; (geom.width * geom.height * 4) as usize];
        render(&mut pixels, geom, parent, &state);
        unsafe {
            update_layered_bitmap(
                state.visual,
                POINT { x: geom.x, y: 0 },
                geom.width,
                geom.height,
                &pixels,
            )
        }
    }

    unsafe fn update_layered_bitmap(
        hwnd: HWND,
        destination: POINT,
        width: i32,
        height: i32,
        pixels: &[u8],
    ) -> Result<(), Box<dyn std::error::Error>> {
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let bitmap = unsafe { CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0) }
            .map_err(|e| format!("CreateDIBSection failed: {e}"))?;
        if bits.is_null() {
            let _ = unsafe { DeleteObject(HGDIOBJ(bitmap.0)) };
            return Err("CreateDIBSection returned null pixel buffer".into());
        }
        unsafe {
            std::ptr::copy_nonoverlapping(pixels.as_ptr(), bits.cast(), pixels.len());
        }

        let dc = unsafe { CreateCompatibleDC(None) };
        if dc.is_invalid() {
            let _ = unsafe { DeleteObject(HGDIOBJ(bitmap.0)) };
            return Err("CreateCompatibleDC failed".into());
        }
        let old = unsafe { SelectObject(dc, HGDIOBJ(bitmap.0)) };
        let size = SIZE {
            cx: width,
            cy: height,
        };
        let source = POINT { x: 0, y: 0 };
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: 255,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        let updated = unsafe {
            UpdateLayeredWindow(
                hwnd,
                None,
                Some(&destination),
                Some(&size),
                Some(dc),
                Some(&source),
                COLORREF(0),
                Some(&blend),
                ULW_ALPHA,
            )
        };
        unsafe {
            SelectObject(dc, old);
            let _ = DeleteDC(dc);
            let _ = DeleteObject(HGDIOBJ(bitmap.0));
        }
        updated.map_err(|e| format!("UpdateLayeredWindow failed: {e}").into())
    }

    fn render(pixels: &mut [u8], geom: Geometry, parent: HWND, state: &CaptionState) {
        let mut canvas = Canvas {
            pixels,
            width: geom.width,
            height: geom.height,
        };
        let button_width = geom.width / BUTTON_COUNT as i32;
        let active = state.active;
        let maximized = unsafe { IsZoomed(parent).as_bool() };

        for (index, button) in CaptionButton::ALL.into_iter().enumerate() {
            let x = index as i32 * button_width;
            let enabled = unsafe { button_enabled(parent, button) };
            let hovered = state.hovering == Some(button) && enabled;
            let pressed = state.pressing == Some(button) && hovered;
            let background_progress = state.background_progress[button.index()];
            let color_progress = state.color_progress[button.index()];

            if button == CaptionButton::Close && (background_progress > 0.0 || pressed) {
                let alpha = if pressed {
                    230
                } else {
                    (255.0 * background_progress).round() as u8
                };
                canvas.fill(x, 0, button_width, geom.height, [196, 43, 28, alpha]);
            } else if background_progress > 0.0 || pressed {
                let channel = if state.dark { 255 } else { 0 };
                let alpha = if pressed {
                    10
                } else {
                    (15.0 * background_progress).round() as u8
                };
                canvas.fill(
                    x,
                    0,
                    button_width,
                    geom.height,
                    [channel, channel, channel, alpha],
                );
            }

            let [r, g, b] = if state.dark {
                [255, 255, 255]
            } else if button == CaptionButton::Close {
                let t = color_progress;
                [
                    (24.0 + (255.0 - 24.0) * t).round() as u8,
                    (24.0 + (255.0 - 24.0) * t).round() as u8,
                    (27.0 + (255.0 - 27.0) * t).round() as u8,
                ]
            } else {
                [24, 24, 27]
            };
            let alpha = if !enabled || (!active && !hovered) {
                92
            } else {
                255
            };
            let color = [r, g, b, alpha];
            let glyph = match button {
                CaptionButton::Minimize => '\u{e921}',
                CaptionButton::Maximize if maximized => '\u{e923}',
                CaptionButton::Maximize => '\u{e922}',
                CaptionButton::Close => '\u{e8bb}',
            };
            if let Some(mask) = unsafe { glyph_mask(button_width, geom.height, geom.dpi, glyph) } {
                canvas.glyph(x, button_width, &mask, color);
            } else {
                canvas.draw_fallback_glyph(x, button_width, button, maximized, geom.dpi, color);
            }
        }
    }

    unsafe fn glyph_mask(width: i32, height: i32, dpi: u32, glyph: char) -> Option<GlyphMask> {
        let key = GlyphMaskKey {
            width,
            height,
            dpi,
            glyph,
        };
        let mut masks = GLYPH_MASKS
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        masks
            .entry(key)
            .or_insert_with(|| {
                unsafe { rasterize_glyph_mask(width, height, dpi, glyph) }.map(Arc::from)
            })
            .clone()
    }

    unsafe fn rasterize_glyph_mask(
        width: i32,
        height: i32,
        dpi: u32,
        glyph: char,
    ) -> Option<Vec<u8>> {
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let bitmap =
            unsafe { CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0) }.ok()?;
        if bits.is_null() {
            let _ = unsafe { DeleteObject(HGDIOBJ(bitmap.0)) };
            return None;
        }
        let dc = unsafe { CreateCompatibleDC(None) };
        if dc.is_invalid() {
            let _ = unsafe { DeleteObject(HGDIOBJ(bitmap.0)) };
            return None;
        }

        let old_bitmap = unsafe { SelectObject(dc, HGDIOBJ(bitmap.0)) };
        let Some(font) = (unsafe { create_caption_font(dc, dpi) }) else {
            unsafe {
                SelectObject(dc, old_bitmap);
                let _ = DeleteDC(dc);
                let _ = DeleteObject(HGDIOBJ(bitmap.0));
            }
            return None;
        };
        let old_font = unsafe { SelectObject(dc, HGDIOBJ(font.0)) };
        unsafe {
            SetBkMode(dc, OPAQUE);
            SetBkColor(dc, COLORREF(0));
            SetTextColor(dc, COLORREF(0x00ff_ffff));
        }

        let mut glyph_buf = [glyph as u32 as u16];
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: width,
            bottom: height,
        };
        let drawn = unsafe {
            DrawTextW(
                dc,
                &mut glyph_buf,
                &mut rect,
                DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            )
        } != 0;

        let result = if drawn {
            let slice = unsafe {
                std::slice::from_raw_parts(bits.cast::<u8>(), (width * height * 4) as usize)
            };
            Some(
                slice
                    .chunks_exact(4)
                    .map(|pixel| calibrated_coverage(pixel[0].max(pixel[1]).max(pixel[2])))
                    .collect(),
            )
        } else {
            None
        };

        unsafe {
            SelectObject(dc, old_font);
            let _ = DeleteObject(HGDIOBJ(font.0));
            SelectObject(dc, old_bitmap);
            let _ = DeleteDC(dc);
            let _ = DeleteObject(HGDIOBJ(bitmap.0));
        }
        result
    }

    unsafe fn create_caption_font(dc: HDC, dpi: u32) -> Option<HFONT> {
        for face in ["Segoe Fluent Icons", "Segoe MDL2 Assets"] {
            let wide: Vec<u16> = face.encode_utf16().chain(std::iter::once(0)).collect();
            let font = unsafe {
                CreateFontW(
                    -scale_px(GLYPH_SIZE_LOGICAL, dpi),
                    0,
                    0,
                    0,
                    FW_NORMAL.0 as i32,
                    0,
                    0,
                    0,
                    DEFAULT_CHARSET,
                    OUT_DEFAULT_PRECIS,
                    CLIP_DEFAULT_PRECIS,
                    ANTIALIASED_QUALITY,
                    DEFAULT_PITCH.0 as u32,
                    PCWSTR(wide.as_ptr()),
                )
            };
            if font.is_invalid() {
                continue;
            }
            let old = unsafe { SelectObject(dc, HGDIOBJ(font.0)) };
            let mut actual = [0u16; 64];
            let length = unsafe { GetTextFaceW(dc, Some(&mut actual)) };
            unsafe { SelectObject(dc, old) };
            let actual = if length > 0 {
                String::from_utf16_lossy(&actual[..length as usize])
                    .trim_end_matches('\0')
                    .to_string()
            } else {
                String::new()
            };
            if actual.eq_ignore_ascii_case(face) {
                return Some(font);
            }
            let _ = unsafe { DeleteObject(HGDIOBJ(font.0)) };
        }
        None
    }

    unsafe fn start_animation(input: HWND) {
        if let Some(parent) = unsafe { controls_parent(input) }
            && let Some(state) = unsafe { caption_state(parent) }
        {
            unsafe { (*state).last_animation_tick = Instant::now() };
        }
        let _ = unsafe { SetTimer(Some(input), ANIMATION_TIMER_ID, ANIMATION_INTERVAL_MS, None) };
    }

    unsafe fn tick_animation(input: HWND, parent: HWND) {
        let Some(state_ptr) = (unsafe { caption_state(parent) }) else {
            let _ = unsafe { KillTimer(Some(input), ANIMATION_TIMER_ID) };
            return;
        };
        let state = unsafe { &mut *state_ptr };
        let hovered = state
            .hovering
            .filter(|button| unsafe { button_enabled(parent, *button) });
        let now = Instant::now();
        let elapsed_ms = now
            .saturating_duration_since(state.last_animation_tick)
            .as_secs_f32()
            * 1000.0;
        state.last_animation_tick = now;
        let background_step = elapsed_ms / BACKGROUND_TRANSITION_MS;
        let color_step = elapsed_ms / COLOR_TRANSITION_MS;
        let mut animating = false;
        for button in CaptionButton::ALL {
            let target = if hovered == Some(button) { 1.0 } else { 0.0 };
            animating |= approach(
                &mut state.background_progress[button.index()],
                target,
                background_step,
            );
            animating |= approach(
                &mut state.color_progress[button.index()],
                target,
                color_step,
            );
        }

        let _ = unsafe { repaint(parent) };
        if !animating {
            let _ = unsafe { KillTimer(Some(input), ANIMATION_TIMER_ID) };
        }
    }

    unsafe fn controls_parent(child: HWND) -> Option<HWND> {
        let parent = unsafe { GetParent(child) }.ok()?;
        (!parent.is_invalid() && unsafe { caption_state(parent) }.is_some()).then_some(parent)
    }

    unsafe fn button_at(input: HWND, lparam: LPARAM) -> Option<CaptionButton> {
        let mut rect = RECT::default();
        if unsafe { GetWindowRect(input, &mut rect) }.is_err() {
            return None;
        }
        let screen_x = (lparam.0 as u32 & 0xffff) as u16 as i16 as i32;
        let screen_y = ((lparam.0 as u32 >> 16) & 0xffff) as u16 as i16 as i32;
        button_for_offset(
            screen_x - rect.left,
            screen_y - rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
        )
    }

    unsafe fn button_enabled(parent: HWND, button: CaptionButton) -> bool {
        let style = unsafe { GetWindowLongW(parent, GWL_STYLE) } as u32;
        match button {
            CaptionButton::Minimize => style & WS_MINIMIZEBOX.0 != 0,
            CaptionButton::Maximize => style & WS_MAXIMIZEBOX.0 != 0,
            CaptionButton::Close => {
                let menu = unsafe { GetSystemMenu(parent, false) };
                if menu.is_invalid() {
                    return true;
                }
                let state = unsafe { GetMenuState(menu, SC_CLOSE, MF_BYCOMMAND) };
                state == u32::MAX || state & (MF_DISABLED.0 | MF_GRAYED.0) == 0
            }
        }
    }

    unsafe fn invoke(parent: HWND, button: CaptionButton) {
        let command = match button {
            CaptionButton::Minimize => SC_MINIMIZE,
            CaptionButton::Maximize if unsafe { IsZoomed(parent).as_bool() } => SC_RESTORE,
            CaptionButton::Maximize => SC_MAXIMIZE,
            CaptionButton::Close => SC_CLOSE,
        };
        let _ = unsafe {
            PostMessageW(
                Some(parent),
                WM_SYSCOMMAND,
                WPARAM(command as usize),
                LPARAM(0),
            )
        };
    }

    unsafe fn show_system_menu(parent: HWND, lparam: LPARAM) {
        let menu = unsafe { GetSystemMenu(parent, false) };
        if menu.is_invalid() {
            return;
        }
        let zoomed = unsafe { IsZoomed(parent).as_bool() };
        let restore_flag = if zoomed { MF_ENABLED } else { MF_GRAYED };
        let normal_flag = if zoomed { MF_GRAYED } else { MF_ENABLED };
        unsafe {
            let _ = EnableMenuItem(menu, SC_RESTORE, MF_BYCOMMAND | restore_flag);
            let _ = EnableMenuItem(menu, SC_MAXIMIZE, MF_BYCOMMAND | normal_flag);
            let _ = EnableMenuItem(menu, SC_MOVE, MF_BYCOMMAND | normal_flag);
            let _ = EnableMenuItem(menu, SC_SIZE, MF_BYCOMMAND | normal_flag);
        }
        let x = (lparam.0 as u32 & 0xffff) as u16 as i16 as i32;
        let y = ((lparam.0 as u32 >> 16) & 0xffff) as u16 as i16 as i32;
        let command = unsafe {
            TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON,
                x,
                y,
                Some(0),
                parent,
                None,
            )
        };
        if command.0 != 0 {
            let _ = unsafe {
                PostMessageW(
                    Some(parent),
                    WM_SYSCOMMAND,
                    WPARAM(command.0 as usize),
                    LPARAM(0),
                )
            };
        }
    }

    unsafe extern "system" fn parent_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        state: usize,
    ) -> LRESULT {
        if msg == WM_NCDESTROY {
            let _ = unsafe { RemoveWindowSubclass(hwnd, Some(parent_subclass_proc), SUBCLASS_ID) };
            if state != 0 {
                let owned = unsafe { Box::from_raw(state as *mut CaptionState) };
                clear_caption_hwnds(owned.input, owned.visual);
                let _ = unsafe { KillTimer(Some(owned.input), ANIMATION_TIMER_ID) };
            }
            return unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
        }
        let result = unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
        match msg {
            WM_SIZE | WM_DPICHANGED | WM_STYLECHANGED | WM_WINDOWPOSCHANGED => unsafe {
                update_position(hwnd);
                let _ = repaint(hwnd);
            },
            WM_ACTIVATE => {
                if let Some(state_ptr) = unsafe { caption_state(hwnd) } {
                    unsafe {
                        (*state_ptr).active = (wparam.0 & 0xffff) != WA_INACTIVE as usize;
                    }
                }
                let _ = unsafe { repaint(hwnd) };
            }
            WM_SETTINGCHANGE | WM_THEMECHANGED => {
                let _ = unsafe { repaint(hwnd) };
            }
            _ => {}
        }
        result
    }

    unsafe extern "system" fn controls_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_ERASEBKGND => return LRESULT(1),
            WM_PAINT => {
                let mut ps = PAINTSTRUCT::default();
                let _ = unsafe { BeginPaint(hwnd, &mut ps) };
                let _ = unsafe { EndPaint(hwnd, &ps) };
                return LRESULT(0);
            }
            WM_SETCURSOR => {
                if let Ok(cursor) = unsafe { LoadCursorW(None, IDC_ARROW) } {
                    unsafe { SetCursor(Some(cursor)) };
                    return LRESULT(1);
                }
            }
            WM_TIMER if wparam.0 == ANIMATION_TIMER_ID => {
                if let Some(parent) = unsafe { controls_parent(hwnd) } {
                    unsafe { tick_animation(hwnd, parent) };
                } else {
                    let _ = unsafe { KillTimer(Some(hwnd), ANIMATION_TIMER_ID) };
                }
                return LRESULT(0);
            }
            WM_NCHITTEST => {
                let Some(parent) = (unsafe { controls_parent(hwnd) }) else {
                    return LRESULT(HTNOWHERE as isize);
                };
                if let Some(state) = unsafe { caption_state(parent) }
                    && unsafe { (*state).visual == hwnd }
                {
                    return LRESULT(HTTRANSPARENT as isize);
                }
                return match unsafe { button_at(hwnd, lparam) } {
                    Some(CaptionButton::Minimize)
                        if unsafe { button_enabled(parent, CaptionButton::Minimize) } =>
                    {
                        LRESULT(HTMINBUTTON as isize)
                    }
                    Some(CaptionButton::Maximize)
                        if unsafe { button_enabled(parent, CaptionButton::Maximize) } =>
                    {
                        LRESULT(HTMAXBUTTON as isize)
                    }
                    Some(CaptionButton::Close)
                        if unsafe { button_enabled(parent, CaptionButton::Close) } =>
                    {
                        LRESULT(HTCLOSE as isize)
                    }
                    _ => LRESULT(HTNOWHERE as isize),
                };
            }
            WM_NCMOUSEMOVE => {
                if let Some(parent) = (unsafe { controls_parent(hwnd) })
                    && let Some(state_ptr) = (unsafe { caption_state(parent) })
                {
                    let button = unsafe { button_at(hwnd, lparam) }
                        .filter(|button| unsafe { button_enabled(parent, *button) });
                    let state = unsafe { &mut *state_ptr };
                    let changed = state.hovering != button;
                    state.hovering = button;
                    if changed {
                        unsafe {
                            start_animation(hwnd);
                            let _ = repaint(parent);
                        }
                    }
                    let mut track = TRACKMOUSEEVENT {
                        cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                        dwFlags: TME_LEAVE | TME_NONCLIENT,
                        hwndTrack: hwnd,
                        dwHoverTime: 0,
                    };
                    let _ = unsafe { TrackMouseEvent(&mut track) };
                }
                return LRESULT(0);
            }
            WM_NCMOUSELEAVE => {
                if let Some(parent) = (unsafe { controls_parent(hwnd) })
                    && let Some(state_ptr) = (unsafe { caption_state(parent) })
                {
                    let state = unsafe { &mut *state_ptr };
                    state.hovering = None;
                    state.pressing = None;
                    unsafe {
                        start_animation(hwnd);
                        let _ = repaint(parent);
                    }
                }
                return LRESULT(0);
            }
            WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK => {
                if let Some(parent) = (unsafe { controls_parent(hwnd) })
                    && let Some(state_ptr) = (unsafe { caption_state(parent) })
                {
                    let button = unsafe { button_at(hwnd, lparam) }
                        .filter(|button| unsafe { button_enabled(parent, *button) });
                    unsafe {
                        (*state_ptr).pressing = button;
                        let _ = repaint(parent);
                    }
                }
                return LRESULT(0);
            }
            WM_NCLBUTTONUP => {
                if let Some(parent) = (unsafe { controls_parent(hwnd) })
                    && let Some(state_ptr) = (unsafe { caption_state(parent) })
                {
                    let released = unsafe { button_at(hwnd, lparam) };
                    let pressed = unsafe { (*state_ptr).pressing.take() };
                    let _ = unsafe { repaint(parent) };
                    if let Some(pressed) = pressed.filter(|pressed| Some(*pressed) == released) {
                        unsafe { invoke(parent, pressed) };
                    }
                }
                return LRESULT(0);
            }
            WM_NCRBUTTONUP => {
                if let Some(parent) = unsafe { controls_parent(hwnd) } {
                    unsafe { show_system_menu(parent, lparam) };
                }
                return LRESULT(0);
            }
            _ => {}
        }
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }
}

#[cfg(target_os = "windows")]
pub use imp::{WindowsTitlebarRuntime, install, is_caption_hwnd};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpi_scaling_keeps_caption_buttons_integral() {
        for (dpi, expected) in [(96, 46), (120, 58), (144, 69), (168, 81), (192, 92)] {
            assert_eq!(scale_px(BUTTON_WIDTH_LOGICAL, dpi), expected);
        }
        assert_eq!(scale_px(CAPTION_HEIGHT_LOGICAL, 96), 32);
        assert_eq!(scale_px(CAPTION_HEIGHT_LOGICAL, 120), 40);
        assert_eq!(scale_px(CAPTION_HEIGHT_LOGICAL, 144), 48);
    }

    #[test]
    fn logical_inset_rounds_up_to_avoid_fractional_dpi_overlap() {
        assert_eq!(logical_ceil(138, 1.0), 138);
        // At 125% DPI, 3 * 58 = 174 physical px = 139.2 logical px -> reserve 140px.
        assert_eq!(logical_ceil(174, 1.25), 140);
        assert_eq!(logical_ceil(207, 1.5), 138);
        assert_eq!(logical_ceil(40, 1.25), 32);
    }

    #[test]
    fn hit_test_maps_three_equal_caption_buttons() {
        assert_eq!(button_for_offset(-1, 10, 138, 32), None);
        assert_eq!(
            button_for_offset(0, 0, 138, 32),
            Some(CaptionButton::Minimize)
        );
        assert_eq!(
            button_for_offset(45, 31, 138, 32),
            Some(CaptionButton::Minimize)
        );
        assert_eq!(
            button_for_offset(46, 10, 138, 32),
            Some(CaptionButton::Maximize)
        );
        assert_eq!(
            button_for_offset(91, 10, 138, 32),
            Some(CaptionButton::Maximize)
        );
        assert_eq!(
            button_for_offset(92, 10, 138, 32),
            Some(CaptionButton::Close)
        );
        assert_eq!(
            button_for_offset(137, 0, 138, 32),
            Some(CaptionButton::Close)
        );
        assert_eq!(button_for_offset(138, 0, 138, 32), None);
        assert_eq!(button_for_offset(10, 32, 138, 32), None);
    }

    #[test]
    fn glyph_edge_calibration_preserves_endpoints() {
        assert_eq!(calibrated_coverage(0), 0);
        assert!(calibrated_coverage(128) < 128);
        assert_eq!(calibrated_coverage(255), 255);
    }

    #[test]
    fn premultiplied_blending_preserves_bgra_invariant() {
        let mut pixels = vec![0u8; 4 * 4];
        let mut canvas = Canvas {
            pixels: &mut pixels,
            width: 2,
            height: 2,
        };
        // Semi-transparent hover fill over clear background.
        canvas.fill(0, 0, 2, 2, [196, 43, 28, 128]);
        assert!(canvas.pixels[0] <= canvas.pixels[3]);
        assert!(canvas.pixels[1] <= canvas.pixels[3]);
        assert!(canvas.pixels[2] <= canvas.pixels[3]);
        assert_eq!(canvas.pixels[3], 128);
        // White glyph pixel at half coverage over red hover.
        canvas.blend(0, 0, [255, 255, 255, 255], 0.5);
        assert!(pixels[0] <= pixels[3]);
        assert!(pixels[1] <= pixels[3]);
        assert!(pixels[2] <= pixels[3]);
        assert!(pixels[3] > 128);
    }

    #[test]
    fn fallback_glyph_paints_non_empty_pixels() {
        for (button, maximized) in [
            (CaptionButton::Minimize, false),
            (CaptionButton::Maximize, false),
            (CaptionButton::Maximize, true),
            (CaptionButton::Close, false),
        ] {
            let mut pixels = vec![0u8; (46 * 32 * 4) as usize];
            let mut canvas = Canvas {
                pixels: &mut pixels,
                width: 46,
                height: 32,
            };
            canvas.draw_fallback_glyph(0, 46, button, maximized, 96, [255, 255, 255, 255]);
            assert!(pixels.chunks_exact(4).any(|px| px[3] > 0));
        }
    }

    #[test]
    fn animation_step_converges_cleanly() {
        let mut value = 0.0;
        assert!(approach(&mut value, 1.0, 0.4));
        assert!((value - 0.4).abs() < 1e-6);
        assert!(approach(&mut value, 1.0, 0.4));
        assert!(!approach(&mut value, 1.0, 0.4));
        assert_eq!(value, 1.0);
    }
}
