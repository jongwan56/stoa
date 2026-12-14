//! Searching agent conversations: the user's requests and the agent's final answers. The Daemon
//! holds them for each open Pane and keeps a copy by session, so a session is still found after
//! its Pane is closed. The copy serves the search only; a Pane is always drawn from the agent's
//! own record, and losing the copy loses nothing but what the search finds.
//!
//! A word is found by the rules of the Web's search (`apps/web/src/search/text-search.ts`), which
//! ranks and marks what this returns: case, accents and width aside, Hangul by its letters from
//! where a character begins, a Hangul word also across other spacing, and initial consonants
//! alone.
use super::*;
use crate::db::ConversationText;
use std::ops::Range;
use stoa_protocol::{AgentSearchPane, AgentSearchResult, AgentSearchSession};
use unicode_normalization::char::decompose_compatible;

/// How many words of a query are looked for.
const MAX_TERMS: usize = 8;
/// How many Panes, and how many sessions, one answer names.
const MAX_PANES: usize = 200;
const MAX_SESSIONS: usize = 1_000;
/// How often the texts of open Panes are saved.
const SAVE_INTERVAL: Duration = Duration::from_secs(3);

/// Whether an item is conversation the search reads: a request or a final answer with text.
pub(super) fn searched(item: &AgentTimelineItem) -> bool {
    matches!(
        item.kind,
        AgentItemKind::UserMessage | AgentItemKind::FinalAnswer
    ) && item
        .text
        .as_deref()
        .is_some_and(|text| !text.trim().is_empty())
}
/// The length of an excerpt and of what it keeps before the found word, in characters.
const EXCERPT_CHARS: usize = 160;
const EXCERPT_LEAD_CHARS: usize = 40;

impl AgentManager {
    /// The Agent Panes and the kept sessions whose conversation holds a word of `query`, each with
    /// the stretches the words were found in. One word is enough to be named; the caller requires
    /// the rest, which may be in a title or description.
    pub async fn search_conversations(&self, query: String) -> AgentSearchResult {
        self.save_conversation_texts().await;
        // Copy the text out so that the search never holds up the Panes' events.
        let (open, sessions) = {
            let runtimes = self.runtimes.lock().await;
            let open: Vec<(PaneId, Vec<String>)> = runtimes
                .iter()
                .map(|(pane_id, runtime)| (*pane_id, conversation(runtime)))
                .filter(|(_, texts)| !texts.is_empty())
                .collect();
            // The open Pane of each kept session, by agent and the session's own ID.
            let sessions: HashMap<(String, String), PaneId> = runtimes
                .iter()
                .filter(|(_, runtime)| kept(runtime))
                .map(|(pane_id, runtime)| {
                    (
                        (runtime.provider.clone(), runtime.thread_id.clone()),
                        *pane_id,
                    )
                })
                .collect();
            (open, sessions)
        };
        let stored = db::load_conversation_texts(&self.pool)
            .await
            .unwrap_or_else(|error| {
                tracing::warn!(%error, "the kept conversation texts could not be read");
                Vec::new()
            });
        stoa_text::spawn_blocking(move || {
            let terms = terms(&query);
            let mut panes: Vec<AgentSearchPane> = open
                .iter()
                .filter_map(|(pane_id, texts)| {
                    let excerpts = excerpts(&terms, texts);
                    (!excerpts.is_empty()).then_some(AgentSearchPane {
                        pane_id: *pane_id,
                        excerpts,
                    })
                })
                .take(MAX_PANES)
                .collect();
            let mut found = Vec::new();
            for (provider, session_id, texts) in &stored {
                let excerpts = excerpts(&terms, texts);
                if excerpts.is_empty() {
                    continue;
                }
                // An open Pane also answers to what was kept of its session before the Daemon
                // last attached to it.
                if let Some(pane_id) = sessions.get(&(provider.clone(), session_id.clone())) {
                    let place = panes.iter().position(|pane| pane.pane_id == *pane_id);
                    if let Some(pane) = place.and_then(|place| panes.get_mut(place)) {
                        for excerpt in &excerpts {
                            if !pane.excerpts.contains(excerpt) {
                                pane.excerpts.push(excerpt.clone());
                            }
                        }
                    } else if panes.len() < MAX_PANES {
                        panes.push(AgentSearchPane {
                            pane_id: *pane_id,
                            excerpts: excerpts.clone(),
                        });
                    }
                }
                if found.len() < MAX_SESSIONS {
                    found.push(AgentSearchSession {
                        provider: provider.clone(),
                        session_id: session_id.clone(),
                        excerpts,
                    });
                }
            }
            AgentSearchResult {
                panes,
                sessions: found,
            }
        })
        .await
        .unwrap_or_default()
    }

    /// Saves the requests and final answers the open Panes received since the last save, by
    /// session.
    pub(super) async fn save_conversation_texts(&self) {
        let unsaved: Vec<(String, String, Vec<ConversationText>)> = {
            let mut runtimes = self.runtimes.lock().await;
            runtimes
                .values_mut()
                .filter(|runtime| kept(runtime) && !runtime.unsaved_texts.is_empty())
                .map(|runtime| {
                    let ids = std::mem::take(&mut runtime.unsaved_texts);
                    // In the conversation's order, which the kept copy keeps.
                    let texts = runtime
                        .order
                        .iter()
                        .filter(|id| ids.contains(*id))
                        .filter_map(|id| runtime.items.get(id))
                        .filter(|item| searched(item))
                        .map(|item| ConversationText {
                            item_id: item.id.clone(),
                            answer: item.kind == AgentItemKind::FinalAnswer,
                            text: item.text.clone().unwrap_or_default(),
                        })
                        .collect();
                    (runtime.provider.clone(), runtime.thread_id.clone(), texts)
                })
                .collect()
        };
        for (provider, session_id, texts) in unsaved {
            if let Err(error) =
                db::save_conversation_texts(&self.pool, &provider, &session_id, &texts).await
            {
                tracing::warn!(%error, "conversation texts could not be kept for search");
            }
        }
    }

    /// Keeps saving what the open Panes receive, for as long as the Daemon runs.
    pub async fn keep_conversation_texts(self: Arc<Self>) {
        let mut interval = tokio::time::interval(SAVE_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            self.save_conversation_texts().await;
        }
    }
}

/// Whether a Pane's texts are kept: its session has its agent's own ID, under which a closed
/// item names it. A subagent's conversation belongs to its parent's session.
fn kept(runtime: &AgentRuntime) -> bool {
    runtime.projection_parent.is_none()
        && !runtime
            .thread_id
            .starts_with(stoa_domain::PENDING_PROVIDER_SESSION_PREFIX)
}

/// A Pane's requests and final answers, newest first.
fn conversation(runtime: &AgentRuntime) -> Vec<String> {
    runtime
        .order
        .iter()
        .rev()
        .filter_map(|id| runtime.items.get(id))
        .filter(|item| {
            matches!(
                item.kind,
                AgentItemKind::UserMessage | AgentItemKind::FinalAnswer
            )
        })
        .filter_map(|item| item.text.clone())
        .filter(|text| !text.trim().is_empty())
        .collect()
}

/// The query's words, folded.
fn terms(query: &str) -> Vec<Vec<char>> {
    let mut terms: Vec<Vec<char>> = Vec::new();
    for word in query.split_whitespace() {
        let term = fold_term(word);
        if !term.is_empty() && !terms.contains(&term) && terms.len() < MAX_TERMS {
            terms.push(term);
        }
    }
    terms
}

/// How many of the query's words `text` holds, by the same rules as the conversation search.
pub(super) fn words_found(query: &str, text: &str) -> usize {
    let folded = FoldedText::new(text);
    terms(query)
        .iter()
        .filter(|term| folded.find(term).is_some())
        .count()
}

/// For each word found in `texts`, the stretch of the first text holding it; `texts` come newest
/// first.
fn excerpts(terms: &[Vec<char>], texts: &[String]) -> Vec<String> {
    let mut waiting: Vec<&Vec<char>> = terms.iter().collect();
    let mut excerpts = Vec::new();
    for text in texts {
        if waiting.is_empty() {
            break;
        }
        let folded = FoldedText::new(text);
        waiting.retain(|term| match folded.find(term) {
            Some(found) => {
                let excerpt = excerpt(text, found);
                if !excerpts.contains(&excerpt) {
                    excerpts.push(excerpt);
                }
                false
            }
            None => true,
        });
    }
    excerpts
}

/// The part of `text` around `found`, on one line, with an ellipsis where text was cut away.
fn excerpt(text: &str, found: Range<usize>) -> String {
    let start = text[..found.start]
        .char_indices()
        .rev()
        .nth(EXCERPT_LEAD_CHARS - 1)
        .map_or(0, |(index, _)| index);
    let mut cut = String::new();
    if start > 0 {
        cut.push('…');
    }
    let mut rest = text[start..].chars();
    cut.extend(
        rest.by_ref()
            .take(EXCERPT_CHARS)
            .map(|char| if char.is_whitespace() { ' ' } else { char }),
    );
    if rest.next().is_some() {
        cut.push('…');
    }
    cut
}

const LEADS: [char; 19] = [
    'ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ', 'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ',
    'ㅌ', 'ㅍ', 'ㅎ',
];
const VOWELS: [&str; 21] = [
    "ㅏ", "ㅐ", "ㅑ", "ㅒ", "ㅓ", "ㅔ", "ㅕ", "ㅖ", "ㅗ", "ㅗㅏ", "ㅗㅐ", "ㅗㅣ", "ㅛ", "ㅜ",
    "ㅜㅓ", "ㅜㅔ", "ㅜㅣ", "ㅠ", "ㅡ", "ㅡㅣ", "ㅣ",
];
const TAILS: [&str; 28] = [
    "", "ㄱ", "ㄲ", "ㄱㅅ", "ㄴ", "ㄴㅈ", "ㄴㅎ", "ㄷ", "ㄹ", "ㄹㄱ", "ㄹㅁ", "ㄹㅂ", "ㄹㅅ",
    "ㄹㅌ", "ㄹㅍ", "ㄹㅎ", "ㅁ", "ㅂ", "ㅂㅅ", "ㅅ", "ㅆ", "ㅇ", "ㅈ", "ㅊ", "ㅋ", "ㅌ", "ㅍ",
    "ㅎ",
];

/// A syllable's place among the Hangul syllables, or `None` for any other character.
fn syllable(char: char) -> Option<usize> {
    ('가'..='힣')
        .contains(&char)
        .then(|| char as usize - '가' as usize)
}

/// A letter typed alone, which a syllable can hold as two.
fn compound(char: char) -> Option<&'static str> {
    Some(match char {
        'ㄳ' => "ㄱㅅ",
        'ㄵ' => "ㄴㅈ",
        'ㄶ' => "ㄴㅎ",
        'ㄺ' => "ㄹㄱ",
        'ㄻ' => "ㄹㅁ",
        'ㄼ' => "ㄹㅂ",
        'ㄽ' => "ㄹㅅ",
        'ㄾ' => "ㄹㅌ",
        'ㄿ' => "ㄹㅍ",
        'ㅀ' => "ㄹㅎ",
        'ㅄ' => "ㅂㅅ",
        'ㅘ' => "ㅗㅏ",
        'ㅙ' => "ㅗㅐ",
        'ㅚ' => "ㅗㅣ",
        'ㅝ' => "ㅜㅓ",
        'ㅞ' => "ㅜㅔ",
        'ㅟ' => "ㅜㅣ",
        'ㅢ' => "ㅡㅣ",
        _ => return None,
    })
}

/// A character as the search compares it: a syllable as its letters, anything else without case
/// or accents.
fn fold_char(char: char, units: &mut Vec<char>) {
    if let Some(index) = syllable(char) {
        units.push(LEADS[index / 588]);
        units.extend(VOWELS[index % 588 / 28].chars());
        units.extend(TAILS[index % 28].chars());
    } else if ('ㄱ'..='ㆎ').contains(&char) {
        // A letter typed alone stays as typed; normalizing would turn it into another code point.
        match compound(char) {
            Some(letters) => units.extend(letters.chars()),
            None => units.push(char),
        }
    } else {
        decompose_compatible(char, |part| {
            if !('\u{300}'..='\u{36f}').contains(&part) {
                units.extend(part.to_lowercase());
            }
        });
    }
}

fn fold_term(word: &str) -> Vec<char> {
    let mut units = Vec::new();
    for char in word.chars() {
        fold_char(char, &mut units);
    }
    units
}

fn hangul(char: char) -> bool {
    ('ㄱ'..='ㆎ').contains(&char) || syllable(char).is_some()
}

#[derive(Clone, Copy, PartialEq)]
enum Fold {
    Plain,
    /// Without spaces, for Korean written with other spacing.
    Joined,
    /// Each syllable as its initial consonant.
    Leads,
}

/// A text folded for comparison, with each unit's place in the original.
struct Folded {
    units: Vec<char>,
    /// The byte range of the original character each unit came from.
    origin: Vec<Range<usize>>,
    /// Whether the unit begins an original character, where a match may begin.
    opens: Vec<bool>,
}

impl Folded {
    fn new(text: &str, fold: Fold) -> Self {
        let mut folded = Self {
            units: Vec::with_capacity(text.len()),
            origin: Vec::with_capacity(text.len()),
            opens: Vec::with_capacity(text.len()),
        };
        for (start, char) in text.char_indices() {
            if fold == Fold::Joined && char.is_whitespace() {
                continue;
            }
            let before = folded.units.len();
            match syllable(char) {
                Some(index) if fold == Fold::Leads => folded.units.push(LEADS[index / 588]),
                _ => fold_char(char, &mut folded.units),
            }
            for unit in before..folded.units.len() {
                folded.origin.push(start..start + char.len_utf8());
                folded.opens.push(unit == before);
            }
        }
        folded
    }

    /// The original bytes of the first place `term` is found from where a character begins.
    fn find(&self, term: &[char]) -> Option<Range<usize>> {
        if term.is_empty() || term.len() > self.units.len() {
            return None;
        }
        (0..=self.units.len() - term.len())
            .find(|&at| self.opens[at] && self.units[at..at + term.len()] == *term)
            .map(|at| self.origin[at].start..self.origin[at + term.len() - 1].end)
    }
}

/// One conversation text, folded each way a word can be found in it.
struct FoldedText<'a> {
    text: &'a str,
    plain: Folded,
    hangul: bool,
    spaced: bool,
}

impl<'a> FoldedText<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            plain: Folded::new(text, Fold::Plain),
            hangul: text.chars().any(hangul),
            spaced: text.chars().any(char::is_whitespace),
        }
    }

    fn find(&self, term: &[char]) -> Option<Range<usize>> {
        if let Some(found) = self.plain.find(term) {
            return Some(found);
        }
        if !self.hangul {
            return None;
        }
        if self.spaced
            && term.iter().copied().any(hangul)
            && let Some(found) = Folded::new(self.text, Fold::Joined).find(term)
        {
            return Some(found);
        }
        if term.len() > 1 && term.iter().all(|char| ('ㄱ'..='ㅎ').contains(char)) {
            return Folded::new(self.text, Fold::Leads).find(term);
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::test_manager;
    use super::*;

    #[derive(Deserialize)]
    struct Case {
        text: String,
        term: String,
        found: bool,
    }

    #[test]
    fn a_word_is_found_as_the_cases_shared_with_the_web_say() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../../web/src/search/match-cases.json")).unwrap();
        assert!(cases.len() > 20);
        for case in cases {
            let found = FoldedText::new(&case.text).find(&fold_term(&case.term));
            assert_eq!(
                found.is_some(),
                case.found,
                "{} in {}",
                case.term,
                case.text
            );
        }
    }

    #[test]
    fn a_found_word_is_located_in_the_original_text() {
        let text = "첫 줄입니다.\n인그레스 전환 계획";
        let located = |term: &str| {
            FoldedText::new(text)
                .find(&fold_term(term))
                .map(|found| &text[found])
        };
        assert_eq!(located("인글"), Some("인그레"));
        assert_eq!(located("ㅈㅎ"), Some("전환"));
        assert_eq!(located("줄입니다.인그레스"), Some("줄입니다.\n인그레스"));
    }

    #[test]
    fn an_excerpt_keeps_the_found_word_and_marks_what_it_cut() {
        let text = format!("{}찾는 단어\n다음 줄{}", "가".repeat(100), "나".repeat(300));
        let start = text.find("찾는").unwrap();
        let cut = excerpt(&text, start..start + "찾는".len());
        assert!(cut.starts_with('…') && cut.ends_with('…'));
        assert_eq!(cut.chars().count(), EXCERPT_CHARS + 2);
        assert!(cut.contains("찾는 단어 다음 줄"));
        assert_eq!(excerpt("짧은 글", 0..3), "짧은 글");
    }

    fn item(id: &str, kind: &str, text: &str) -> AgentTimelineItem {
        serde_json::from_value(json!({
            "id": id, "turnId": "turn", "kind": kind, "status": "completed", "text": text,
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn a_search_names_each_pane_a_word_is_found_in_with_its_newest_excerpt() {
        let manager = test_manager().await;
        let (ingress, mail, quiet) = (PaneId::new(), PaneId::new(), PaneId::new());
        for (pane, items) in [
            (
                ingress,
                vec![
                    item("u1", "userMessage", "ingress-nginx 취약점을 확인해줘"),
                    item("a1", "finalAnswer", "Gateway API로 전환을 권합니다."),
                    // Progress is not conversation.
                    item("p1", "progress", "메일 도구를 호출"),
                    item("u2", "userMessage", "전환 일정도 잡아줘"),
                ],
            ),
            (mail, vec![item("u1", "userMessage", "안 읽은 메일 정리")]),
            (quiet, vec![]),
        ] {
            manager
                .insert_runtime(pane, "claude".into(), pane.to_string())
                .await;
            let mut runtimes = manager.runtimes.lock().await;
            let runtime = runtimes.get_mut(&pane).unwrap();
            for item in items {
                state::upsert(runtime, item);
            }
        }
        let found = |query: &'static str| {
            let manager = Arc::clone(&manager);
            async move {
                let mut panes = manager.search_conversations(query.into()).await.panes;
                panes.sort_by_key(|pane| pane.pane_id != ingress);
                panes
                    .into_iter()
                    .map(|pane| (pane.pane_id, pane.excerpts))
                    .collect::<Vec<_>>()
            }
        };
        // The newest text holding the word is the excerpt; a word found nowhere names no Pane.
        assert_eq!(
            found("전환").await,
            vec![(ingress, vec!["전환 일정도 잡아줘".to_owned()])]
        );
        // Each word brings its own excerpt, and one word is enough to name a Pane.
        assert_eq!(
            found("gateway ㅊㅇㅈ 메일").await,
            vec![
                (
                    ingress,
                    vec![
                        "Gateway API로 전환을 권합니다.".to_owned(),
                        "ingress-nginx 취약점을 확인해줘".to_owned(),
                    ]
                ),
                (mail, vec!["안 읽은 메일 정리".to_owned()]),
            ]
        );
        assert!(found("없는말").await.is_empty());
        assert!(found("   ").await.is_empty());
    }

    #[tokio::test]
    async fn a_session_is_still_found_after_its_pane_is_closed() {
        let manager = test_manager().await;
        let (pane, draft) = (PaneId::new(), PaneId::new());
        let pending = format!("{}draft", stoa_domain::PENDING_PROVIDER_SESSION_PREFIX);
        manager
            .insert_runtime(pane, "codex".into(), "native-session".into())
            .await;
        manager
            .insert_runtime(draft, "claude".into(), pending.clone())
            .await;
        {
            let mut runtimes = manager.runtimes.lock().await;
            for (id, text) in [
                ("u1", "무선 게임패드 추천해줘"),
                ("u2", "컨트롤러 버튼 배치는?"),
            ] {
                state::upsert(
                    runtimes.get_mut(&pane).unwrap(),
                    item(id, "userMessage", text),
                );
            }
            state::upsert(
                runtimes.get_mut(&draft).unwrap(),
                item("u1", "userMessage", "컨트롤러 펌웨어 업데이트"),
            );
        }
        let sessions = |query: &'static str| {
            let manager = Arc::clone(&manager);
            async move {
                let result = manager.search_conversations(query.into()).await;
                (
                    result.panes.len(),
                    result
                        .sessions
                        .into_iter()
                        .map(|session| (session.provider, session.session_id, session.excerpts))
                        .collect::<Vec<_>>(),
                )
            }
        };
        let kept = vec![(
            "codex".to_owned(),
            "native-session".to_owned(),
            vec!["컨트롤러 버튼 배치는?".to_owned()],
        )];
        // Both Panes are open; only the session that has its agent's own ID is kept.
        assert_eq!(sessions("컨트롤러").await, (2, kept.clone()));

        // A final answer received again replaces what was kept.
        for text in ["8BitDo를 권합", "8BitDo Ultimate 2를 권합니다."] {
            manager.save_conversation_texts().await;
            state::upsert(
                manager.runtimes.lock().await.get_mut(&pane).unwrap(),
                item("stoa-answer:turn", "finalAnswer", text),
            );
        }
        // Closing a Pane keeps what it received since the last save.
        manager.close(pane).await;
        assert_eq!(sessions("컨트롤러").await, (1, kept));
        assert_eq!(
            sessions("8bitdo ㄱㅇㅍㄷ").await,
            (
                0,
                vec![(
                    "codex".to_owned(),
                    "native-session".to_owned(),
                    vec![
                        "8BitDo Ultimate 2를 권합니다.".to_owned(),
                        "무선 게임패드 추천해줘".to_owned()
                    ],
                )]
            )
        );

        // Once the draft's session has its own ID, what the Pane holds is kept under it.
        {
            let mut runtimes = manager.runtimes.lock().await;
            let runtime = runtimes.get_mut(&draft).unwrap();
            manager
                .bind_provider_session(draft, runtime, &json!({"sessionId": "native-draft"}))
                .await;
        }
        manager.close(draft).await;
        assert_eq!(
            sessions("펌웨어").await,
            (
                0,
                vec![(
                    "claude".to_owned(),
                    "native-draft".to_owned(),
                    vec!["컨트롤러 펌웨어 업데이트".to_owned()],
                )]
            )
        );
    }
}
