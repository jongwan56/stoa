//! The plaintext control boundaries may carry identifiers, bounded codes, and the documented
//! exceptions. A new unconstrained string must either be a reviewed exception or be sealed.
#![cfg(feature = "schema")]

use std::{collections::BTreeSet, path::Path};

use schemars::schema_for;
use serde_json::Value;
use stoa_protocol::{AgentDaemonHeader, DaemonMessage, FileDownloadHeader};

#[test]
fn daemon_to_server_schemas_only_allow_reviewed_clear_strings() {
    // A field skipped only by Schemars would disappear from the recursive walk while
    // remaining on the Serde wire.
    reject_schema_only_skips(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"));
    let schemas = [
        ("control", schema_for!(DaemonMessage)),
        ("agent", schema_for!(AgentDaemonHeader)),
        ("download", schema_for!(FileDownloadHeader)),
    ];
    let mut paths = BTreeSet::new();
    for (name, schema) in schemas {
        let root = serde_json::to_value(schema).unwrap();
        collect_strings(&root, &root, name, &mut paths);
    }
    let allowed = BTreeSet::<String>::from_iter(
        [
            "agent.type",
            "control/heartbeat.sentAt",
            "control/hello.capabilities[]",
            "control/hello.hosts[].version",
            "control/hello.platform",
            "control/hello.version",
            "control/hostVersions.hosts[].version",
            "control/jobHookResult.body",
            // Cryptographic pairing metadata. The flattened statement keeps a decimal revision.
            "control.generations[].envelope",
            "control.generations[].commitment",
            "control.generations[].removalRevision",
            "control.generations[].signature",
            "control.identityKey",
            "control.macH",
            "control.nonceH",
            "control.removalRevision",
            "control/previewStateResult.response/cookies.cookies[].name",
            "control/previewStateResult.response/cookies.cookies[].path",
            "control/previewStateResult.response/cookies.cookies[].value",
            "download/ready.etag",
            "download/ready.fileName",
            "download/ready.mimeType",
        ]
        .into_iter()
        .map(str::to_owned),
    );
    assert_eq!(paths, allowed);
}

fn reject_schema_only_skips(directory: &Path) {
    for entry in directory.read_dir().unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            reject_schema_only_skips(&path);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            let source = std::fs::read_to_string(&path).unwrap();
            for attribute in source
                .split("#[")
                .skip(1)
                .filter_map(|tail| tail.split_once(']'))
            {
                let compact: String = attribute
                    .0
                    .chars()
                    .filter(|ch| !ch.is_whitespace())
                    .collect();
                assert!(
                    !compact.split("schemars(").skip(1).any(|args| {
                        ["skip", "skip_serializing", "skip_deserializing"]
                            .iter()
                            .any(|option| {
                                args.split(')')
                                    .next()
                                    .unwrap()
                                    .split(',')
                                    .any(|arg| arg == *option)
                            })
                    }),
                    "Schemars must describe the Serde wire in {}",
                    path.display()
                );
            }
        }
    }
}

fn collect_strings(root: &Value, schema: &Value, at: &str, strings: &mut BTreeSet<String>) {
    if let Some(reference) = schema["$ref"].as_str() {
        if reference != "#/$defs/Sealed" && reference != "#/$defs/SealedTag" {
            let target = root
                .pointer(reference.strip_prefix('#').expect("local schema reference"))
                .expect("schema reference target");
            collect_strings(root, target, at, strings);
        }
        return;
    }
    let typed_uuid = schema["format"] == "uuid";
    let choices = schema.get("enum").is_some() || schema.get("const").is_some();
    let kind = &schema["type"];
    let accepts_any_value = schema == true
        || schema.as_object().is_some_and(|object| {
            object
                .keys()
                .all(|key| matches!(key.as_str(), "default" | "description" | "title"))
        });
    if accepts_any_value
        || (!typed_uuid
            && !choices
            && (kind == "string"
                || kind
                    .as_array()
                    .is_some_and(|types| types.iter().any(|kind| kind == "string"))))
    {
        strings.insert(at.to_owned());
    }
    let scoped = schema
        .pointer("/properties/type/const")
        .and_then(Value::as_str)
        .map_or_else(|| at.to_owned(), |tag| format!("{at}/{tag}"));
    if let Some(properties) = schema["properties"].as_object() {
        for (name, value) in properties {
            collect_strings(root, value, &format!("{scoped}.{name}"), strings);
        }
    }
    if let Some(items) = schema.get("items") {
        collect_strings(root, items, &format!("{scoped}[]"), strings);
    }
    if let Some(values) = schema
        .get("additionalProperties")
        .filter(|value| value.is_object())
    {
        collect_strings(root, values, &format!("{scoped}.*"), strings);
    }
    for keyword in ["oneOf", "anyOf", "allOf"] {
        if let Some(branches) = schema[keyword].as_array() {
            for branch in branches {
                collect_strings(root, branch, &scoped, strings);
            }
        }
    }
}
