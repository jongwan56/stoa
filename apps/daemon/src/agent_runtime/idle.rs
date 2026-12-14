//! The time an idle Pane keeps its provider's process.
use std::{future, time::Duration};
use tokio::time::Instant;

const KEEP_IDLE: Duration = Duration::from_secs(60 * 60);
const AFTER_PEER_MESSAGE: Duration = KEEP_IDLE.saturating_mul(6);
const DRAIN_IDLE: Duration = Duration::from_secs(3 * 60);

pub(super) struct IdleClock {
    last_used: Instant,
    deadline: Instant,
    saw_peer: bool,
    draining: bool,
}

impl Default for IdleClock {
    fn default() -> Self {
        let now = Instant::now();
        Self {
            last_used: now,
            deadline: now + KEEP_IDLE,
            saw_peer: false,
            draining: false,
        }
    }
}

impl IdleClock {
    pub(super) fn used(&mut self) {
        self.last_used = Instant::now();
        self.recompute();
    }

    pub(super) fn received_peer(&mut self) {
        self.saw_peer = true;
        self.used();
    }

    pub(super) fn set_saw_peer(&mut self, saw_peer: bool) {
        self.saw_peer = saw_peer;
        self.recompute();
    }

    pub(super) fn saw_peer(&self) -> bool {
        self.saw_peer
    }

    /// Shortens the idle release window for non-peer sessions while this Host is being drained
    /// onto a newer generation. Peer-messaging Claude sessions keep their longer release window
    /// and rely on warm handover instead of shutting off permanently.
    pub(super) fn set_draining(&mut self, draining: bool) {
        if self.draining != draining {
            self.draining = draining;
            self.recompute();
        }
    }

    pub(super) fn idle_elapsed(&self) -> Duration {
        self.last_used.elapsed()
    }

    fn recompute(&mut self) {
        let interval = if self.saw_peer {
            AFTER_PEER_MESSAGE
        } else if self.draining {
            DRAIN_IDLE
        } else {
            KEEP_IDLE
        };
        self.deadline = self.last_used + interval;
    }

    pub(super) fn deadline(&self, running: bool) -> Option<Instant> {
        running.then_some(self.deadline)
    }
}

pub(super) async fn wait(deadline: Option<Instant>) {
    if let Some(deadline) = deadline {
        tokio::time::sleep_until(deadline).await;
    } else {
        future::pending().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peer_messages_extend_the_idle_period_until_the_process_ends() {
        let mut clock = IdleClock::default();
        assert!(clock.deadline(true).unwrap() <= Instant::now() + KEEP_IDLE);
        clock.received_peer();
        assert!(clock.deadline(true).unwrap() > Instant::now() + KEEP_IDLE);
        clock.used();
        assert!(clock.deadline(true).unwrap() > Instant::now() + KEEP_IDLE);
        assert_eq!(clock.deadline(false), None);
        assert!(IdleClock::default().deadline(true).unwrap() <= Instant::now() + KEEP_IDLE);
    }

    #[test]
    fn draining_shortens_idle_period_for_non_peer_sessions_only() {
        let mut clock = IdleClock::default();
        clock.set_draining(true);
        assert!(clock.deadline(true).unwrap() <= Instant::now() + DRAIN_IDLE);
        clock.received_peer();
        assert!(clock.deadline(true).unwrap() > Instant::now() + KEEP_IDLE);
    }
}
