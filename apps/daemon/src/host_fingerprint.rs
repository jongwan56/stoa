//! Keeps `agent_host::GENERATION` and `terminal_host::GENERATION` honest.
//!
//! A Daemon replaces or reports a running Host only by its generation, so a change to what a Host
//! does must come with a new generation. `apps/daemon/host-fingerprints.json` records, per Host,
//! the generation and a hash of every input that decides the Host's behavior. When an input
//! changes, this test fails until the generation is bumped or, for a verified pure refactor, the
//! record is written again:
//!
//! ```sh
//! STOA_RECORD_HOST_FINGERPRINTS=1 cargo test -p stoa-daemon --lib host_fingerprint
//! ```
//!
//! Inputs are read from the source tree. This works in build containers without Git metadata.
//! Line endings are normalized and test modules are left out.
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const RECORD: &str = "host-fingerprints.json";
const RECORD_VARIABLE: &str = "STOA_RECORD_HOST_FINGERPRINTS";

/// Where a Host's behavior comes from, relative to the repository root.
enum Input {
    /// Rust code of the Host process, up to its trailing `#[cfg(test)] mod tests`.
    Rust(&'static str),
    Data(&'static str),
}

/// The Thin Agent Process Host: owns provider CLI subprocesses, raw stdio replay and ACP
/// terminals. Provider protocol interpreters, history, registry, catalog and settings live in the
/// Daemon (`crate::agent_runtime`) and never require replacing a running Agent Host.
const AGENT_HOST: &[Input] = &[
    Input::Rust("apps/daemon/src/agent_host/server.rs"),
    Input::Rust("apps/daemon/src/agent_host/wire.rs"),
    Input::Rust("apps/daemon/src/agent_host/acp_terminals.rs"),
    Input::Rust("apps/daemon/src/telemetry/exporter.rs"),
    Input::Rust("crates/telemetry/src/lib.rs"),
    Input::Rust("crates/telemetry/src/export_policy.rs"),
    Input::Data("crates/telemetry/export-attributes.json"),
    Input::Rust("apps/daemon/src/native_stdio.rs"),
    Input::Rust("apps/daemon/src/local_wire.rs"),
    Input::Rust("apps/daemon/src/process.rs"),
    Input::Rust("apps/daemon/src/error.rs"),
];

/// The Terminal Host process.
const TERMINAL_HOST: &[Input] = &[
    Input::Rust("apps/daemon/src/terminal_host/server.rs"),
    Input::Rust("apps/daemon/src/terminal_host/shell.rs"),
    Input::Rust("apps/daemon/src/terminal_host/wire.rs"),
    Input::Rust("apps/daemon/src/terminal_host/workloads.rs"),
    Input::Rust("apps/daemon/src/resources.rs"),
    Input::Rust("apps/daemon/src/local_wire.rs"),
    Input::Rust("apps/daemon/src/process.rs"),
    Input::Rust("apps/daemon/src/error.rs"),
];

fn repository() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// Text normalized the same on every platform and checkout.
fn normalized(bytes: Vec<u8>) -> Vec<u8> {
    let mut normalized = Vec::with_capacity(bytes.len());
    let mut bytes = bytes.into_iter().peekable();
    while let Some(byte) = bytes.next() {
        if byte == b'\r' && bytes.peek() == Some(&b'\n') {
            continue;
        }
        normalized.push(byte);
    }
    normalized
}

fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn read(path: &str) -> Vec<u8> {
    let bytes = std::fs::read(repository().join(path))
        .unwrap_or_else(|error| panic!("Host input {path} cannot be read: {error}"));
    normalized(bytes)
}

/// The code of a Rust file without its trailing test module, which never reaches a binary.
fn without_tests(path: &str, source: &[u8]) -> Vec<u8> {
    let source = String::from_utf8(source.to_vec())
        .unwrap_or_else(|_| panic!("Host input {path} is not UTF-8"));
    let lines = source.split_inclusive('\n').collect::<Vec<_>>();
    let start = lines.windows(2).position(|pair| {
        pair[0].starts_with("#[cfg(")
            && pair[0].contains("test")
            && pair[1].starts_with("mod tests")
    });
    let Some(start) = start else {
        return source.into_bytes();
    };
    // Only the module's closing brace may start a line after it opens: anything else at the top
    // level would be left out with the module.
    assert!(
        lines[start + 2..]
            .iter()
            .filter(|line| !line.trim().is_empty() && !line.starts_with(char::is_whitespace))
            .all(|line| line.trim_end() == "}"),
        "{path}: code follows its test module, which this fingerprint would skip"
    );
    lines[..start].concat().into_bytes()
}

/// Each input's hash, by its path.
fn fingerprint(inputs: &[Input]) -> BTreeMap<String, Value> {
    let mut hashes = BTreeMap::new();
    for input in inputs {
        match input {
            Input::Rust(path) => {
                let source = without_tests(path, &read(path));
                hashes.insert((*path).to_owned(), json!(digest(&source)));
            }
            Input::Data(path) => {
                hashes.insert((*path).to_owned(), json!(digest(&read(path))));
            }
        }
    }
    hashes
}

struct Host {
    key: &'static str,
    name: &'static str,
    constant: &'static str,
    generation: u16,
    inputs: BTreeMap<String, Value>,
}

fn hosts() -> [Host; 2] {
    let agent = fingerprint(AGENT_HOST);
    let mut terminal = fingerprint(TERMINAL_HOST);
    terminal.insert(
        "stoa_protocol::TERMINAL_COMMAND_MAX_CHARS".into(),
        json!(stoa_protocol::TERMINAL_COMMAND_MAX_CHARS),
    );
    [
        Host {
            key: "agentHost",
            name: "Agent Host",
            constant: "agent_host::GENERATION in apps/daemon/src/agent_host.rs",
            generation: crate::agent_host::GENERATION,
            inputs: agent,
        },
        Host {
            key: "terminalHost",
            name: "Terminal Host",
            constant: "terminal_host::GENERATION in apps/daemon/src/terminal_host.rs",
            generation: crate::terminal_host::GENERATION,
            inputs: terminal,
        },
    ]
}

/// What changed between the recorded and the current inputs.
fn changes(recorded: &Value, current: &BTreeMap<String, Value>) -> Vec<String> {
    let recorded = recorded
        .as_object()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .collect::<BTreeMap<_, _>>();
    let mut changes = Vec::new();
    for (path, value) in current {
        match recorded.get(path) {
            None => changes.push(format!("added    {path}")),
            Some(old) if old != value => changes.push(format!("changed  {path}")),
            Some(_) => {}
        }
    }
    for path in recorded.keys().filter(|path| !current.contains_key(*path)) {
        changes.push(format!("removed  {path}"));
    }
    changes
}

#[test]
fn host_side_changes_come_with_a_new_generation() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(RECORD);
    let hosts = hosts();
    if std::env::var_os(RECORD_VARIABLE).is_some() {
        let record = hosts
            .iter()
            .map(|host| {
                (
                    host.key.to_owned(),
                    json!({"generation": host.generation, "inputs": host.inputs}),
                )
            })
            .collect::<serde_json::Map<_, _>>();
        let mut text = serde_json::to_string_pretty(&Value::Object(record)).unwrap();
        text.push('\n');
        std::fs::write(&path, text).unwrap();
        return;
    }
    let record: Value = serde_json::from_slice(
        &std::fs::read(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display())),
    )
    .unwrap();
    let rerecord = format!("{RECORD_VARIABLE}=1 cargo test -p stoa-daemon --lib host_fingerprint");
    let mut failures = Vec::new();
    for host in &hosts {
        let recorded = &record[host.key];
        let recorded_generation = recorded["generation"].as_u64();
        let changes = changes(&recorded["inputs"], &host.inputs);
        if recorded_generation != Some(u64::from(host.generation)) {
            failures.push(format!(
                "{} generation is {}, but apps/daemon/{RECORD} was recorded for {}. Record the \
                 inputs of the new generation:\n    {rerecord}",
                host.name,
                host.generation,
                recorded_generation.map_or_else(|| "none".into(), |value| value.to_string()),
            ));
        } else if !changes.is_empty() {
            failures.push(format!(
                "{} code changed while {} stayed {}:\n    {}\n\
                 - If the change alters what the {} does, bump {} and record again.\n\
                 - If it is a verified pure refactor that keeps the behavior, record again \
                 without a bump.\n\
                 Record with:\n    {rerecord}",
                host.name,
                host.constant,
                host.generation,
                changes.join("\n    "),
                host.name,
                host.constant,
            ));
        }
    }
    assert!(failures.is_empty(), "\n{}\n", failures.join("\n\n"));
}

#[test]
fn inputs_read_the_same_on_every_platform() {
    // Windows checkouts may end lines with CRLF; source archives and Unix checkouts with LF.
    assert_eq!(normalized(b"a\r\nb\rc\n".to_vec()), b"a\nb\rc\n");
    let source = "fn host() {}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() {}\n}\n";
    assert_eq!(
        without_tests("x.rs", source.as_bytes()),
        b"fn host() {}\n\n"
    );
    let windows = "fn host() {}\n#[cfg(all(test, windows))]\nmod tests {\n}\n";
    assert_eq!(without_tests("x.rs", windows.as_bytes()), b"fn host() {}\n");
    // A test helper outside the test module stays part of the code.
    let helper = "#[cfg(test)]\npub fn fixture() {}\n";
    assert_eq!(without_tests("x.rs", helper.as_bytes()), helper.as_bytes());
}

#[test]
#[should_panic(expected = "code follows its test module")]
fn code_after_a_trailing_test_module_is_refused() {
    let source = "fn host() {}\n#[cfg(test)]\nmod tests {\n    fn t() {}\n}\nfn after() {}\n";
    without_tests("x.rs", source.as_bytes());
}
