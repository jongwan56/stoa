//! Fixed-window request counts per key, kept in memory only: a restart forgets them. They bound
//! what one client address or one relayed Server can ask of this Server, not what it may do over
//! days.

use std::{
    collections::HashMap,
    hash::Hash,
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

pub struct WindowLimit<K> {
    limit: u32,
    window: Duration,
    /// Keys tracked at once; past this, windows that have ended are forgotten first, then the
    /// oldest window.
    max_keys: usize,
    windows: Mutex<HashMap<K, Window>>,
}

struct Window {
    started: Instant,
    count: u32,
}

impl<K: Eq + Hash + Clone> WindowLimit<K> {
    pub fn new(limit: u32, window: Duration, max_keys: usize) -> Self {
        Self {
            limit,
            window,
            max_keys,
            windows: Mutex::new(HashMap::new()),
        }
    }

    fn windows(&self) -> MutexGuard<'_, HashMap<K, Window>> {
        self.windows.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Counts one request for `key`, or returns how long until its window ends when the window
    /// is full.
    pub fn take(&self, key: &K, now: Instant) -> Result<(), Duration> {
        let mut windows = self.windows();
        if !windows.contains_key(key) && windows.len() >= self.max_keys {
            windows.retain(|_, window| now.duration_since(window.started) < self.window);
            if windows.len() >= self.max_keys
                && let Some(oldest) = windows
                    .iter()
                    .min_by_key(|(_, window)| window.started)
                    .map(|(key, _)| key.clone())
            {
                windows.remove(&oldest);
            }
        }
        let window = windows.entry(key.clone()).or_insert(Window {
            started: now,
            count: 0,
        });
        if now.duration_since(window.started) >= self.window {
            *window = Window {
                started: now,
                count: 0,
            };
        }
        if window.count >= self.limit {
            return Err(self.window - now.duration_since(window.started));
        }
        window.count += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_window_waits_for_its_end_and_then_starts_again() {
        let limit = WindowLimit::new(2, Duration::from_secs(60), 8);
        let start = Instant::now();
        assert!(limit.take(&"a", start).is_ok());
        assert!(limit.take(&"a", start).is_ok());
        assert_eq!(
            limit.take(&"a", start + Duration::from_secs(20)),
            Err(Duration::from_secs(40))
        );
        assert!(limit.take(&"b", start).is_ok(), "keys count apart");
        assert!(limit.take(&"a", start + Duration::from_secs(60)).is_ok());
    }

    #[test]
    fn past_its_key_bound_it_forgets_ended_windows_then_the_oldest() {
        let limit = WindowLimit::new(1, Duration::from_secs(60), 2);
        let start = Instant::now();
        assert!(limit.take(&1, start).is_ok());
        assert!(limit.take(&2, start + Duration::from_secs(1)).is_ok());
        assert!(limit.take(&3, start + Duration::from_secs(2)).is_ok());
        // Key 1 was the oldest and is forgotten; key 2 is still counted.
        assert!(limit.take(&1, start + Duration::from_secs(3)).is_ok());
        assert!(limit.take(&3, start + Duration::from_secs(3)).is_err());
    }
}
