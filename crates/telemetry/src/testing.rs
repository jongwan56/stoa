//! In-memory record of emitted events for tests (feature `testing`).
//!
//! Recording is process-wide because events are often emitted from other tasks or threads. Tests
//! running concurrently share it, so select your own events by a unique attribute (such as `pane`)
//! or trace ID rather than counting everything.

use std::{collections::BTreeMap, sync::Mutex};

use opentelemetry::logs::{AnyValue, Severity};

/// One emitted event.
#[derive(Clone, Debug)]
pub struct Recorded {
    pub name: &'static str,
    pub error: bool,
    pub trace: Option<u128>,
    pub strings: BTreeMap<String, String>,
    pub numbers: BTreeMap<String, f64>,
}

static RECORDED: Mutex<Vec<Recorded>> = Mutex::new(Vec::new());

pub(crate) fn record(event: &crate::Event) {
    let mut strings = BTreeMap::new();
    let mut numbers = BTreeMap::new();
    for (key, value) in &event.attributes {
        match value {
            AnyValue::Double(number) => {
                numbers.insert(key.to_string(), *number);
            }
            AnyValue::String(text) => {
                strings.insert(key.to_string(), text.to_string());
            }
            _ => {}
        }
    }
    if let Ok(mut recorded) = RECORDED.lock() {
        recorded.push(Recorded {
            name: event.name,
            error: event.severity == Severity::Error,
            trace: event.trace,
            strings,
            numbers,
        });
    }
}

/// Every event emitted so far in this process.
pub fn events() -> Vec<Recorded> {
    RECORDED
        .lock()
        .map(|recorded| recorded.clone())
        .unwrap_or_default()
}
