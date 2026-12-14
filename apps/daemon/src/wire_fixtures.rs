//! Captured runtime messages: snapshots, Host events and the Host agents' settings, which tests
//! read as the Daemon does.
use serde_json::Value;
use stoa_domain::PaneId;

macro_rules! fixture {
    ($name:literal) => {
        serde_json::from_str::<Value>(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/src/test-fixtures/wire/",
            $name
        )))
        .expect(concat!($name, " is JSON"))
    };
}

/// The snapshots the runtime answers an `open` with, before and after a turn.
pub(crate) fn open() -> Value {
    fixture!("open.json")
}

/// The Host agents' settings actions and their inventory.
pub(crate) fn agents() -> Value {
    fixture!("agents.json")
}

/// Host events of one turn: start, message, permission, completion and attention.
pub(crate) fn host_events() -> Value {
    fixture!("host-events.json")
}

/// The Pane every fixture speaks about.
pub(crate) fn pane() -> PaneId {
    "00000000-0000-4000-8000-000000000001"
        .parse()
        .expect("the fixture Pane is a Pane ID")
}
