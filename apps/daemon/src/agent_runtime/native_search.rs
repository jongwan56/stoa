//! Match words within displayed conversation blocks without counting Markdown syntax.
use crate::error::{DaemonError, DaemonResult};
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use regex::{Regex, RegexBuilder};

pub(super) struct Search {
    pattern: Regex,
}

impl Search {
    pub(super) fn new(query: &str) -> DaemonResult<Option<Self>> {
        let pattern = query
            .split_whitespace()
            .map(regex::escape)
            .collect::<Vec<_>>()
            .join(r"\s+");
        if pattern.is_empty() {
            return Ok(None);
        }
        let pattern = RegexBuilder::new(&pattern)
            .case_insensitive(true)
            .build()
            .map_err(|error| {
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.agents.searchQueryInvalid",
                    error = error
                ))
            })?;
        Ok(Some(Self { pattern }))
    }

    pub(super) fn matches(&self, text: &str, markdown: bool) -> usize {
        let text = text.replace('\r', "");
        if !markdown {
            return self.pattern.find_iter(&text).count();
        }
        let mut count = 0;
        let mut block = String::new();
        let mut images = 0u32;
        for event in Parser::new_ext(
            &text,
            Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH,
        ) {
            match event {
                Event::Start(Tag::Image { .. }) => images += 1,
                Event::End(TagEnd::Image) => images = images.saturating_sub(1),
                Event::Text(text)
                | Event::Code(text)
                | Event::InlineHtml(text)
                | Event::Html(text)
                    if images == 0 =>
                {
                    block.push_str(&text)
                }
                Event::SoftBreak | Event::HardBreak if images == 0 => block.push('\n'),
                Event::End(
                    TagEnd::Paragraph
                    | TagEnd::Heading(_)
                    | TagEnd::CodeBlock
                    | TagEnd::Item
                    | TagEnd::TableCell
                    | TagEnd::HtmlBlock,
                ) => {
                    count += self.pattern.find_iter(&block).count();
                    block.clear();
                }
                _ => {}
            }
        }
        count + self.pattern.find_iter(&block).count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_displayed_text_and_ignores_link_targets_and_block_boundaries() {
        let pattern = Search::new("words to find").unwrap().unwrap();
        assert_eq!(
            pattern.matches("[Words](https://words.to.find) to **find**", true),
            1
        );
        assert_eq!(pattern.matches("words to\n\nfind", true), 0);
        assert_eq!(pattern.matches("words to\n\nfind", false), 1);
        assert_eq!(pattern.matches("words  to\nfind", true), 1);
        assert_eq!(pattern.matches("![words to find](picture.png)", true), 0);
    }
}
