use std::{collections::BTreeMap, fmt::Display};

use serde::{Deserialize, Serialize};

/// A sentence the Server or a Host says to several people at once, each of whom reads it in their
/// own language: its key in the Server's and Host's catalogs (`crates/text/resources`), its slot
/// values, and the sentence in the sender's language for a reader that does not know the key.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalizedText {
    pub key: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub params: BTreeMap<String, String>,
    pub text: String,
}

impl LocalizedText {
    /// The sentence under `key`, filled from `params`, in the language of the work in progress.
    pub fn new(key: &str, params: &[(&str, &dyn Display)]) -> Self {
        Self {
            key: key.to_owned(),
            params: params
                .iter()
                .map(|(name, value)| ((*name).to_owned(), value.to_string()))
                .collect(),
            text: stoa_text::text(key, params),
        }
    }

    /// The sentence in the language of the work in progress, as for a reader in this process; as
    /// the sender wrote it when this build's catalogs cannot say it from the key and values (words
    /// no catalog holds, or a newer sender's sentence).
    pub fn render(&self) -> String {
        let params = self
            .params
            .iter()
            .map(|(name, value)| (name.as_str(), value as &dyn Display))
            .collect::<Vec<_>>();
        stoa_text::said(&self.key, &params).unwrap_or_else(|| self.text.clone())
    }

    /// Words no catalog holds, such as a system's own error text, which every reader sees as
    /// they are.
    pub fn verbatim(text: impl Into<String>) -> Self {
        Self {
            key: String::new(),
            params: BTreeMap::new(),
            text: text.into(),
        }
    }
}

/// A sentence of the Host's catalogs (`crates/text/resources`) beside the words an Agent Pane or
/// the person's conversation also receives in the Host's language: its full key as `kind` (such
/// as `daemonAgents.recovery.reconnecting`) and its slot values. A page renders it in its own
/// language with `agentText()`, which reads the Host's catalogs by full key, and shows the words
/// sent beside it for a key it does not know. A field holding one is named after the words it
/// renders with a `Text` suffix (`blockedReason`, `blockedReasonText`).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct AgentText {
    pub kind: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub params: BTreeMap<String, String>,
}

/// The areas of the Host's catalogs whose sentences a page renders by full key.
const AGENT_TEXT_AREAS: [&str; 2] = ["daemon", "daemonAgents"];

impl AgentText {
    /// The sentence under `key`, filled from `params`, in the language of the work in progress,
    /// and the key and values each reader renders it from. Use it through [`agent_text!`].
    pub fn say(key: &str, params: &[(&str, &dyn Display)]) -> (String, Self) {
        debug_assert!(
            AGENT_TEXT_AREAS.iter().any(|area| key
                .strip_prefix(area)
                .is_some_and(|rest| rest.starts_with('.'))),
            "a page renders only the daemon and daemonAgents areas by key: {key}"
        );
        (
            stoa_text::text(key, params),
            Self {
                kind: key.to_owned(),
                params: params
                    .iter()
                    .map(|(name, value)| ((*name).to_owned(), value.to_string()))
                    .collect(),
            },
        )
    }

    /// The sentence in the language of the work in progress, as for the one reader a request
    /// answers.
    pub fn render(&self) -> String {
        let params = self
            .params
            .iter()
            .map(|(name, value)| (name.as_str(), value as &dyn Display))
            .collect::<Vec<_>>();
        stoa_text::text(&self.kind, &params)
    }
}

/// The Host's sentence for several readers, rendered for those who do not know its key in the
/// language of the work in progress.
impl From<AgentText> for LocalizedText {
    fn from(said: AgentText) -> Self {
        Self {
            text: said.render(),
            key: said.kind,
            params: said.params,
        }
    }
}

/// `agent_text!(key, name = value, ...)` with a literal key of the `daemon` or `daemonAgents`
/// area: the sentence in the language of the work in progress, and the [`AgentText`] each reader
/// renders it from in their own.
#[macro_export]
macro_rules! agent_text {
    ($key:expr $(,)?) => {
        $crate::AgentText::say($key, &[])
    };
    // A block, so the borrowed slot values end with it rather than outliving the statement
    // (across an `.await`, where they would make the future not `Send`).
    ($key:expr, $($name:ident = $value:expr),+ $(,)?) => {{
        $crate::AgentText::say($key, &[$((stringify!($name), &$value as &dyn ::std::fmt::Display)),+])
    }};
}

/// A [`LocalizedText`] for several readers, from a catalog key and `name = value` slots.
#[macro_export]
macro_rules! localized {
    ($key:expr $(,)?) => {
        $crate::LocalizedText::new($key, &[])
    };
    // A block for the same reason as `agent_text!`.
    ($key:expr, $($name:ident = $value:expr),+ $(,)?) => {{
        $crate::LocalizedText::new($key, &[$((stringify!($name), &$value as &dyn ::std::fmt::Display)),+])
    }};
}

#[cfg(test)]
mod tests {
    /// What a Host says keeps its key and reads in any language from it.
    #[test]
    fn a_host_sentence_keeps_its_key_and_reads_in_each_language() {
        let (words, said) = agent_text!("daemon.agent.unsupportedRequest", method = "review");
        assert_eq!(said.kind, "daemon.agent.unsupportedRequest");
        assert_eq!(said.params["method"], "review");
        assert_eq!(said.render(), words);
        for language in stoa_text::Language::ALL {
            assert_eq!(
                stoa_text::sync_scope(language, || said.render()),
                stoa_text::text_in(
                    language,
                    "daemon.agent.unsupportedRequest",
                    &[("method", &"review")]
                )
            );
        }
    }

    /// A sentence stored for several readers reads in each reader's language, and words no
    /// catalog holds read as they were written.
    #[test]
    fn a_stored_sentence_reads_in_the_readers_language() {
        use stoa_text::{Language, sync_scope, text_in};
        let stored = sync_scope(Language::Ko, || {
            crate::LocalizedText::from(agent_text!("daemon.jobs.skip.overlap").1)
        });
        let english = text_in(Language::En, "daemon.jobs.skip.overlap", &[]);
        assert_ne!(stored.text, english);
        assert_eq!(sync_scope(Language::En, || stored.render()), english);
        assert_eq!(
            crate::LocalizedText::verbatim("disk full").render(),
            "disk full"
        );
    }

    /// A sentence this build cannot say from the values it came with reads as it was written:
    /// one said by count without a count, or with a slot left empty.
    #[test]
    fn a_stored_sentence_without_its_values_reads_as_written() {
        use stoa_text::{Language, sync_scope};
        let counted = sync_scope(Language::En, || {
            localized!("daemon.jobs.upgradeWaitsForShellWork", count = 2)
        });
        assert_eq!(
            sync_scope(Language::Ko, || counted.render()),
            stoa_text::text_in(
                Language::Ko,
                "daemon.jobs.upgradeWaitsForShellWork",
                &[("count", &2)]
            )
        );
        for params in [vec![], vec![("count", "two")]] {
            let stored = crate::LocalizedText {
                params: params
                    .into_iter()
                    .map(|(name, value)| (name.to_owned(), value.to_owned()))
                    .collect(),
                ..counted.clone()
            };
            assert_eq!(sync_scope(Language::Ko, || stored.render()), counted.text);
        }
        let slotted = crate::LocalizedText {
            params: Default::default(),
            ..sync_scope(Language::En, || {
                localized!("daemon.agent.unsupportedRequest", method = "review")
            })
        };
        assert_eq!(sync_scope(Language::Ko, || slotted.render()), slotted.text);
    }
}
