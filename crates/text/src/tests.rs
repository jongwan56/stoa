use std::{collections::BTreeSet, path::Path};

use super::*;

fn keys(language: Language) -> BTreeSet<String> {
    catalogs()
        .get(&language)
        .map(|sentences| {
            sentences
                .keys()
                .map(|key| {
                    ["_one", "_other"]
                        .iter()
                        .find_map(|suffix| key.strip_suffix(suffix))
                        .unwrap_or(key)
                        .to_owned()
                })
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn every_language_has_the_same_sentences() {
    let english = keys(Language::En);
    for language in Language::ALL {
        let other = keys(language);
        let missing: Vec<_> = english.difference(&other).collect();
        let extra: Vec<_> = other.difference(&english).collect();
        assert!(missing.is_empty(), "{} lacks {missing:?}", language.tag());
        assert!(
            extra.is_empty(),
            "{} has {extra:?} English lacks",
            language.tag()
        );
    }
}

#[test]
fn a_language_comes_from_a_tag_or_the_best_accepted_one() {
    assert_eq!(Language::parse("ko-KR"), Some(Language::Ko));
    assert_eq!(Language::parse("en_GB"), Some(Language::En));
    assert_eq!(Language::parse("fr"), None);
    assert_eq!(
        Language::from_accept_language("fr-FR, ko;q=0.8, en;q=0.5"),
        Some(Language::Ko)
    );
    assert_eq!(
        Language::from_accept_language("en-US,en;q=0.9,ko;q=0.8"),
        Some(Language::En)
    );
    assert_eq!(
        Language::from_accept_language("ko;q=0, en;q=0.1"),
        Some(Language::En)
    );
    assert_eq!(Language::from_accept_language("fr, de"), None);
    // The weight's name is case-insensitive, and a weight outside 0 to 1 is not a preference.
    assert_eq!(
        Language::from_accept_language("ko;Q=0, en;q=0.5"),
        Some(Language::En)
    );
    assert_eq!(
        Language::from_accept_language("ko ; q = 0.4, en;q=0.5"),
        Some(Language::En)
    );
    for weight in ["q=2", "q=inf", "q=NaN", "q=-1", "q", "Q ", "q="] {
        assert_eq!(
            Language::from_accept_language(&format!("ko;{weight}, en")),
            Some(Language::En),
            "{weight}"
        );
    }
}

#[test]
fn slots_fill_plurals_follow_the_language_and_missing_sentences_fall_back() {
    assert_eq!(
        fill("{{a}} and {{ b }}", &[("a", &1), ("b", &"two")]),
        "1 and two"
    );
    assert_eq!(fill("{{missing}} stays", &[]), "{{missing}} stays");
    assert_eq!(plural(Language::En, 1), "one");
    assert_eq!(plural(Language::En, 2), "other");
    assert_eq!(plural(Language::Ko, 1), "other");
    assert_eq!(
        text_in(Language::Ko, "nowhere.to.be.found", &[]),
        "nowhere.to.be.found"
    );
}

#[tokio::test]
async fn work_speaks_the_language_of_its_scope() {
    let outside = current();
    assert_eq!(outside, Language::system());
    assert_eq!(scope(Language::Ko, async { current() }).await, Language::Ko);
    assert_eq!(sync_scope(Language::En, current), Language::En);
    assert_eq!(current(), outside);
    // Blocking work goes on in the language of the work that started it.
    for language in Language::ALL {
        let blocking = sync_scope(language, || spawn_blocking(current));
        assert_eq!(blocking.await.unwrap(), language);
    }
}

/// Every literal key the Server and the Daemon name exists in English.
#[test]
fn every_sentence_the_code_names_exists() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut missing = Vec::new();
    let mut visit = |directory: &Path| {
        let mut stack = vec![directory.to_path_buf()];
        while let Some(directory) = stack.pop() {
            for entry in std::fs::read_dir(&directory).expect("readable source directory") {
                let path = entry.expect("readable entry").path();
                if path.ends_with("crates/text") || path.ends_with("target") {
                    continue;
                }
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().is_some_and(|extension| extension == "rs") {
                    let source = std::fs::read_to_string(&path).expect("readable source");
                    // `text!(` (which `agent_text!(` ends with), `localized!(` and
                    // `text_in(language,` with the key on the same line or, as rustfmt wraps a
                    // long call, on the next.
                    let calls = ["text!(", "localized!(", "text_in("];
                    for call in calls {
                        for (index, matched) in source.match_indices(call) {
                            let mut rest = source[index + matched.len()..].trim_start();
                            if call == "text_in(" {
                                let Some(comma) = rest.find(',') else {
                                    continue;
                                };
                                rest = rest[comma + 1..].trim_start();
                            }
                            let Some(rest) = rest.strip_prefix('"') else {
                                continue;
                            };
                            let key: String = rest
                                .chars()
                                .take_while(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '_')
                                .collect();
                            if !has_text(&key) {
                                missing.push(format!("{}: {key}", path.display()));
                            }
                        }
                    }
                }
            }
        }
    };
    for directory in ["apps/server/src", "apps/daemon/src", "crates"] {
        visit(&root.join(directory));
    }
    assert!(missing.is_empty(), "unknown sentences: {missing:#?}");
}
