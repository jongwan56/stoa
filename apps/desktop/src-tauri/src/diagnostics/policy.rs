//! Detection is based on independent signals, not a browser timer diagnosing itself.

pub const HANG_MS: u64 = 5_000;
pub const BROWSER_STALE_MS: u64 = 15_000;
pub const STARTUP_GRACE_MS: u64 = 30_000;

#[derive(Default)]
pub struct Observation {
    pub now: u64,
    pub started: u64,
    pub ui_responsive: bool,
    pub ui_tick: u64,
    pub foreground: bool,
    pub visible: bool,
    pub browser_tick: u64,
    pub native_inputs: u64,
    pub browser_inputs: u64,
    pub browser_frames: u64,
    pub navigation: u64,
    /// The main frame shows a registered Server's page, whose browser probe reports. The bundled
    /// start page has no probe, so only native checks apply to it.
    pub probe_expected: bool,
    pub closing: bool,
}

#[derive(Default)]
pub struct Detector {
    previous: Option<Observation>,
    unresponsive_since: Option<u64>,
    input_since: Option<u64>,
    pending_inputs: u64,
    frame_since: Option<u64>,
    foreground_since: Option<u64>,
    incident: Option<&'static str>,
}

impl Detector {
    /// One capture per continuous incident. Recovery re-arms; suspend/navigation reset baselines.
    pub fn observe(&mut self, next: Observation) -> Option<&'static str> {
        if self.previous.as_ref().is_some_and(|p| {
            next.now.saturating_sub(p.now) > HANG_MS || next.navigation != p.navigation
        }) {
            *self = Self::default();
        }
        let ui_stuck = !next.ui_responsive
            || (next.ui_tick != 0 && next.now.saturating_sub(next.ui_tick) >= HANG_MS);
        if ui_stuck {
            self.unresponsive_since.get_or_insert(next.now);
        } else {
            self.unresponsive_since = None;
        }
        if next.foreground && next.visible {
            self.foreground_since.get_or_insert(next.now);
        } else {
            self.foreground_since = None;
            self.input_since = None;
            self.pending_inputs = 0;
            self.frame_since = None;
        }
        if let Some(p) = &self.previous {
            if next.browser_inputs != p.browser_inputs || !next.foreground {
                self.input_since = None;
                self.pending_inputs = 0;
            } else if next.native_inputs > p.native_inputs {
                self.input_since.get_or_insert(next.now);
                self.pending_inputs += next.native_inputs - p.native_inputs;
            }
            if next.browser_frames != p.browser_frames || !next.foreground {
                self.frame_since = None;
            } else if next.browser_tick != 0 {
                self.frame_since.get_or_insert(next.now);
            }
        }
        let elapsed = |since: Option<u64>, threshold| {
            since.is_some_and(|t| next.now.saturating_sub(t) >= threshold)
        };
        let warmed = next.now.saturating_sub(next.started) >= STARTUP_GRACE_MS;
        let active = elapsed(self.foreground_since, BROWSER_STALE_MS);
        let probed = next.probe_expected;
        let reason = if elapsed(self.unresponsive_since, HANG_MS) {
            Some(if next.closing {
                "close_hang"
            } else {
                "ui_hang"
            })
        } else if probed && warmed && active && next.browser_tick == 0 {
            Some("browser_probe_missing")
        } else if probed
            && active
            && next.browser_tick != 0
            && next.now.saturating_sub(next.browser_tick) >= BROWSER_STALE_MS
        {
            Some("browser_heartbeat_stale")
        } else if probed
            && !next.closing
            && self.pending_inputs >= 3
            && elapsed(self.input_since, HANG_MS)
        {
            Some("input_delivery_stalled")
        } else if probed && active && elapsed(self.frame_since, BROWSER_STALE_MS) {
            Some("render_stalled")
        } else {
            None
        };
        let capture = reason.filter(|reason| self.incident != Some(*reason));
        self.incident = reason;
        self.previous = Some(next);
        capture
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(now: u64) -> Observation {
        Observation {
            now,
            ui_responsive: true,
            ui_tick: now,
            foreground: true,
            visible: true,
            browser_tick: now,
            browser_frames: now,
            probe_expected: true,
            ..Default::default()
        }
    }

    #[test]
    fn start_page_without_a_probe_reports_only_native_hangs() {
        let mut d = Detector::default();
        let mut reasons = Vec::new();
        for t in (1_000..=40_000).step_by(1_000) {
            let mut s = sample(t);
            s.probe_expected = false;
            s.browser_tick = 0;
            s.browser_frames = 0;
            // Clicks on the start page reach the DOM, but no probe counts them.
            s.native_inputs = t / 1_000;
            s.ui_responsive = !(35_000..=40_000).contains(&t);
            if let Some(reason) = d.observe(s) {
                reasons.push(reason);
            }
        }
        assert_eq!(reasons, ["ui_hang"]);
    }

    #[test]
    fn captures_native_hang_while_browser_keeps_rendering_and_rearms_after_recovery() {
        let mut d = Detector::default();
        let mut reasons = Vec::new();
        for t in (1_000..=20_000).step_by(1_000) {
            let mut s = sample(t);
            s.ui_responsive = !(2_000..=9_000).contains(&t) && t < 12_000;
            if let Some(reason) = d.observe(s) {
                reasons.push(reason);
            }
        }
        assert_eq!(reasons, ["ui_hang", "ui_hang"]);
    }

    #[test]
    fn detects_input_loss_with_live_ui_and_browser_heartbeats() {
        let mut d = Detector::default();
        let mut reason = None;
        for t in (1_000..=8_000).step_by(1_000) {
            let mut s = sample(t);
            s.native_inputs = t / 1_000;
            reason = reason.or(d.observe(s));
        }
        assert_eq!(reason, Some("input_delivery_stalled"));
    }

    #[test]
    fn hidden_idle_and_suspend_do_not_generate_hang_dumps() {
        let mut d = Detector::default();
        for t in [1_000, 2_000, 300_000, 301_000, 302_000] {
            let mut s = sample(t);
            s.foreground = false;
            s.visible = false;
            s.browser_tick = 1_000;
            assert_eq!(d.observe(s), None);
        }
    }

    #[test]
    fn detects_missing_probe_and_browser_stall_without_input() {
        for tick in [0, 1_000] {
            let mut d = Detector::default();
            let mut reasons = Vec::new();
            for t in (1_000..=35_000).step_by(1_000) {
                let mut s = sample(t);
                s.browser_tick = tick;
                if let Some(r) = d.observe(s) {
                    reasons.push(r);
                }
            }
            assert!(reasons.contains(&if tick == 0 {
                "browser_probe_missing"
            } else {
                "browser_heartbeat_stale"
            }));
        }
    }

    #[test]
    fn native_input_with_dom_delivery_is_not_a_stall_and_navigation_resets() {
        let mut d = Detector::default();
        for t in (1_000..=20_000).step_by(1_000) {
            let mut s = sample(t);
            s.native_inputs = t;
            s.browser_inputs = t;
            s.navigation = u64::from(t >= 10_000);
            assert_eq!(d.observe(s), None);
        }
    }
}
