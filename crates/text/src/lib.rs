//! The Server's and the Daemon's words, in the language of the person they answer.
//!
//! Sentences live in `resources/<language>/<area>.json`, as the Web's do: nested groups under
//! dotted keys, `{{name}}` slots, and plural forms (`key_one`, `key_other`) chosen by a numeric
//! `count`. English has every sentence; another language may leave one out, which then reads in
//! English.
//!
//! Which language a sentence takes is the language of the work in progress: the Server and the
//! Daemon run each request from a device inside [`scope`] with that device's language, so
//! [`text!`] needs no language argument. Work outside any request (startup, timers, messages
//! every device shows) uses this computer's language ([`Language::system`]); a message several
//! people read carries the sentence's key and slot values beside it (`stoa_protocol`'s
//! `LocalizedText` and `AgentText`), which each reader renders in their own language.

use std::{collections::HashMap, fmt::Display, future::Future, sync::OnceLock};

include!(concat!(env!("OUT_DIR"), "/catalogs.rs"));

#[derive(Clone, Copy, Debug, Default, Eq, Hash, PartialEq)]
pub enum Language {
    #[default]
    En,
    Ko,
}

impl Language {
    pub const ALL: [Self; 2] = [Self::En, Self::Ko];

    /// The BCP 47 tag, as the Web names it.
    pub fn tag(self) -> &'static str {
        match self {
            Self::En => "en",
            Self::Ko => "ko",
        }
    }

    /// The language a tag such as `ko-KR` names, if Stoa speaks it.
    pub fn parse(tag: &str) -> Option<Self> {
        let primary = tag.trim().split(['-', '_']).next()?.to_ascii_lowercase();
        Self::ALL
            .into_iter()
            .find(|language| language.tag() == primary)
    }

    /// The preferred language of an `Accept-Language` header that Stoa speaks.
    pub fn from_accept_language(header: &str) -> Option<Self> {
        let mut ranked: Vec<(f32, usize, Self)> = header
            .split(',')
            .enumerate()
            .filter_map(|(position, item)| {
                let mut parts = item.split(';');
                let language = Self::parse(parts.next()?)?;
                // A weight is `q=` in any case, from 0 to 1; an item with a malformed one, such as
                // a `q` without a value, is ignored rather than read at full weight.
                let quality = parts
                    .find_map(|part| {
                        let (name, value) = part
                            .split_once('=')
                            .map_or((part, None), |(name, value)| (name, Some(value)));
                        name.trim().eq_ignore_ascii_case("q").then_some(value)
                    })
                    .map_or(Some(1.0), |value| value?.trim().parse::<f32>().ok())
                    .filter(|quality| (0.0..=1.0).contains(quality))?;
                (quality > 0.0).then_some((quality, position, language))
            })
            .collect();
        ranked.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
        ranked.first().map(|(_, _, language)| *language)
    }

    /// The language this computer's own work speaks: `STOA_LANGUAGE` when it names one Stoa
    /// speaks, else the system's preferred language that Stoa speaks, else English.
    pub fn system() -> Self {
        static SYSTEM: OnceLock<Language> = OnceLock::new();
        *SYSTEM.get_or_init(|| {
            std::env::var("STOA_LANGUAGE")
                .ok()
                .and_then(|value| Self::parse(&value))
                .or_else(|| sys_locale::get_locales().find_map(|tag| Self::parse(&tag)))
                .unwrap_or_default()
        })
    }
}

tokio::task_local! {
    static CURRENT: Language;
}

/// The language of the work in progress: the asking device's inside [`scope`], else this
/// computer's.
pub fn current() -> Language {
    CURRENT
        .try_with(|language| *language)
        .unwrap_or_else(|_| Language::system())
}

/// Runs `work` with `language` as the language of its sentences. Tasks it spawns do not inherit
/// it; they scope themselves when they answer the same person. Blocking work started with
/// [`spawn_blocking`] does.
pub async fn scope<F: Future>(language: Language, work: F) -> F::Output {
    CURRENT.scope(language, work).await
}

/// Runs `work` synchronously with `language` as the language of its sentences.
pub fn sync_scope<R>(language: Language, work: impl FnOnce() -> R) -> R {
    CURRENT.sync_scope(language, work)
}

/// Runs blocking `work` on Tokio's blocking pool in the language of the work in progress, which a
/// blocking task would not otherwise inherit. The Server and the Daemon use it in place of
/// `tokio::task::spawn_blocking` (their `clippy.toml` disallows that).
pub fn spawn_blocking<R: Send + 'static>(
    work: impl FnOnce() -> R + Send + 'static,
) -> tokio::task::JoinHandle<R> {
    let language = current();
    tokio::task::spawn_blocking(move || sync_scope(language, work))
}

type Sentences = HashMap<String, String>;

fn catalogs() -> &'static HashMap<Language, Sentences> {
    static CATALOGS: OnceLock<HashMap<Language, Sentences>> = OnceLock::new();
    CATALOGS.get_or_init(|| {
        let mut catalogs: HashMap<Language, Sentences> = HashMap::new();
        for (tag, area, json) in FILES {
            let language = Language::parse(tag).unwrap_or_else(|| panic!("unknown language {tag}"));
            let catalog: serde_json::Value = serde_json::from_str(json)
                .unwrap_or_else(|error| panic!("resources/{tag}/{area}.json: {error}"));
            flatten(
                &catalog,
                area.to_string(),
                catalogs.entry(language).or_default(),
            );
        }
        catalogs
    })
}

fn flatten(value: &serde_json::Value, key: String, into: &mut Sentences) {
    match value {
        serde_json::Value::String(sentence) => {
            into.insert(key, sentence.clone());
        }
        serde_json::Value::Object(group) => {
            for (name, value) in group {
                flatten(value, format!("{key}.{name}"), into);
            }
        }
        _ => panic!("{key}: a catalog holds only sentences and groups"),
    }
}

/// Whether English, which has every sentence, has one under `key` or plural forms of it.
pub fn has_text(key: &str) -> bool {
    let english = &catalogs()[&Language::En];
    english.contains_key(key) || english.contains_key(&format!("{key}_other"))
}

/// The sentence under `key` in `language`, with its slots filled from `values`. A numeric
/// `count` first picks the language's plural form. A key nobody has reads as itself.
pub fn text_in(language: Language, key: &str, values: &[(&str, &dyn Display)]) -> String {
    match sentence_in(language, key, values) {
        Some(sentence) => fill(sentence, values),
        None => key.to_owned(),
    }
}

/// The sentence under `key` in the language of the work in progress ([`current`]).
pub fn text(key: &str, values: &[(&str, &dyn Display)]) -> String {
    text_in(current(), key, values)
}

/// The sentence another process said by `key` and `values` (a `LocalizedText`), in the language
/// of the work in progress, or `None` when this build cannot say it with them: no catalog has
/// `key`, it has only plural forms and `values` hold no integer `count`, or a slot has no value.
pub fn said(key: &str, values: &[(&str, &dyn Display)]) -> Option<String> {
    let sentence = sentence_in(current(), key, values)?;
    slots(sentence)
        .all(|slot| values.iter().any(|(name, _)| *name == slot))
        .then(|| fill(sentence, values))
}

/// The sentence under `key` in `language`, or in English when `language` leaves it out; with an
/// integer `count` among `values`, its plural form first.
fn sentence_in(
    language: Language,
    key: &str,
    values: &[(&str, &dyn Display)],
) -> Option<&'static str> {
    let count = values
        .iter()
        .find(|(name, _)| *name == "count")
        .and_then(|(_, value)| value.to_string().parse::<i64>().ok());
    let lookup = |language: Language| {
        let sentences = catalogs().get(&language)?;
        count
            .and_then(|count| sentences.get(&format!("{key}_{}", plural(language, count))))
            .or_else(|| sentences.get(key))
            .map(String::as_str)
    };
    lookup(language).or_else(|| lookup(Language::En))
}

fn plural(language: Language, count: i64) -> &'static str {
    match language {
        Language::En if count == 1 => "one",
        Language::En | Language::Ko => "other",
    }
}

/// The `{{name}}` slots of a sentence, by name.
fn slots(sentence: &str) -> impl Iterator<Item = &str> {
    let mut rest = sentence;
    std::iter::from_fn(move || {
        let start = rest.find("{{")?;
        let length = rest[start + 2..].find("}}")?;
        let name = rest[start + 2..start + 2 + length].trim();
        rest = &rest[start + 4 + length..];
        Some(name)
    })
}

fn fill(sentence: &str, values: &[(&str, &dyn Display)]) -> String {
    let mut filled = String::with_capacity(sentence.len());
    let mut rest = sentence;
    while let Some(start) = rest.find("{{") {
        let Some(length) = rest[start + 2..].find("}}") else {
            break;
        };
        let name = rest[start + 2..start + 2 + length].trim();
        filled.push_str(&rest[..start]);
        match values.iter().find(|(slot, _)| *slot == name) {
            Some((_, value)) => filled.push_str(&value.to_string()),
            None => filled.push_str(&rest[start..start + 4 + length]),
        }
        rest = &rest[start + 4 + length..];
    }
    filled.push_str(rest);
    filled
}

/// `text!("area.key")` or `text!("area.key", name = value, ...)`: the sentence in the language
/// of the work in progress.
#[macro_export]
macro_rules! text {
    ($key:expr $(,)?) => {
        $crate::text($key, &[])
    };
    ($key:expr, $($name:ident = $value:expr),+ $(,)?) => {
        $crate::text($key, &[$((stringify!($name), &$value as &dyn ::std::fmt::Display)),+])
    };
}

#[cfg(test)]
mod tests;
