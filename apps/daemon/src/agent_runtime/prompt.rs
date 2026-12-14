//! Translate the prompt a Stoa Pane sends into the provider's input blocks.
use crate::error::{DaemonError, DaemonResult};
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Format {
    Codex,
    Claude,
    Acp,
}

pub(super) struct Prompt {
    text: String,
    pub id: String,
    pub input: Vec<Value>,
    images: Vec<Value>,
    has_details: bool,
}

impl Prompt {
    pub(super) fn read(args: &Value, format: Format) -> DaemonResult<Self> {
        let source = &args[0];
        let id = nonempty(&args[1]).ok_or_else(|| {
            DaemonError::said(stoa_protocol::agent_text!(
                "daemonAgents.prompt.noMessageId"
            ))
        })?;
        let message = source
            .as_str()
            .or_else(|| source["text"].as_str())
            .unwrap_or_default();
        let attachments = source["wireAttachments"].as_array().into_iter().flatten();
        let mut paths = Vec::new();
        let mut details = Vec::new();
        for attachment in attachments {
            if attachment["type"] == "uploaded_file" {
                if let Some(path) = attachment["path"].as_str() {
                    paths.push(path);
                }
            } else {
                details.push(attachment_text(attachment)?);
            }
        }
        let text = std::iter::once(message.trim())
            .chain(paths)
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        let mut input = Vec::new();
        if !text.is_empty() {
            input.push(text_input(&text, format));
        }
        let mut images = Vec::new();
        for image in source["images"].as_array().into_iter().flatten() {
            let mime = image["mimeType"]
                .as_str()
                .filter(|mime| match format {
                    Format::Acp => mime.starts_with("image/"),
                    Format::Codex if *mime == "image/tiff" => true,
                    _ => matches!(
                        *mime,
                        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
                    ),
                })
                .ok_or_else(|| {
                    DaemonError::said(stoa_protocol::agent_text!(
                        "daemonAgents.prompt.imageFormat"
                    ))
                })?;
            let data = nonempty(&image["data"]).ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!("daemonAgents.prompt.imageEmpty"))
            })?;
            input.push(match format {
                Format::Codex => json!({"type":"image","url":format!("data:{mime};base64,{data}")}),
                Format::Claude => {
                    json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}})
                }
                Format::Acp => json!({"type":"image","mimeType":mime,"data":data}),
            });
            images.push(json!({"mimeType":mime}));
        }
        let mut previous_is_text = !text.is_empty() && images.is_empty();
        let has_details = !details.is_empty();
        for detail in details {
            if previous_is_text && format == Format::Codex {
                input.push(text_input(&format!("\n\n{detail}"), format));
            } else {
                input.push(text_input(&detail, format));
            }
            previous_is_text = true;
        }
        if input.is_empty() {
            input.push(text_input("", format));
        }
        Ok(Self {
            text,
            id: id.into(),
            input,
            images,
            has_details,
        })
    }

    pub(super) fn from_wire_input(id: String, input: &[Value], format: Format) -> Self {
        let mut texts = Vec::new();
        let mut images = Vec::new();
        for block in input {
            match block["type"].as_str() {
                Some("text") => {
                    if let Some(text) = block["text"].as_str()
                        && !text.is_empty()
                    {
                        texts.push(text.to_owned());
                    }
                }
                Some("image") => {
                    let mime = match format {
                        Format::Codex => block["url"]
                            .as_str()
                            .and_then(|url| url.strip_prefix("data:"))
                            .and_then(|rest| rest.split(';').next())
                            .unwrap_or("image/png"),
                        Format::Claude => block["source"]["media_type"]
                            .as_str()
                            .unwrap_or("image/png"),
                        Format::Acp => block["mimeType"].as_str().unwrap_or("image/png"),
                    };
                    images.push(json!({"mimeType": mime}));
                }
                _ => {}
            }
        }
        let text = texts.first().cloned().unwrap_or_default();
        let text = if format == Format::Codex {
            super::codex_questions::decode(&text)
                .map(|answers| super::codex_questions::display(&answers))
                .unwrap_or(text)
        } else {
            text
        };
        Self {
            text,
            id,
            input: input.to_vec(),
            images,
            has_details: texts.len() > 1,
        }
    }

    pub(super) fn codex_question_reply(wire: String, text: String) -> Self {
        Self {
            text,
            id: uuid::Uuid::new_v4().to_string(),
            input: vec![text_input(&wire, Format::Codex)],
            images: Vec::new(),
            has_details: false,
        }
    }

    pub(super) fn codex_answered_question(&self) -> Option<String> {
        let answers = super::codex_questions::decode(self.input.first()?["text"].as_str()?)?;
        answers
            .first()
            .and_then(super::codex_questions::answered_item)
    }

    pub(super) fn text(&self) -> &str {
        &self.text
    }

    pub(super) fn image_count(&self) -> usize {
        self.images.len()
    }

    pub(super) fn has_details(&self) -> bool {
        self.has_details
    }

    pub(super) fn clear_recorded_images(&mut self) {
        self.images.clear();
    }

    pub(super) fn slash_name(&self) -> Option<&str> {
        self.text
            .split_whitespace()
            .next()?
            .strip_prefix('/')
            .filter(|word| !word.is_empty())
    }

    pub(super) fn simple_slash(&self) -> Option<(&str, &str)> {
        if self.input.len() != 1 {
            return None;
        }
        let name = self.slash_name()?;
        if name.contains('/') {
            return None;
        }
        let args = self
            .text
            .trim()
            .strip_prefix('/')?
            .strip_prefix(name)?
            .trim();
        Some((name, args))
    }

    /// The command of a text-only `!command` message.
    pub(super) fn shell_command(&self) -> Option<&str> {
        (self.input.len() == 1)
            .then(|| self.text.trim().strip_prefix('!'))
            .flatten()
    }

    pub(super) fn place_command_last(&mut self) {
        if self.input.len() > 1 {
            let command = self.input.remove(0);
            self.input.push(command);
        }
    }

    pub(super) fn event(self, turn: &str, provider_message: Option<&str>) -> Value {
        let message = provider_message.unwrap_or(&self.id);
        let mut item = json!({"type":"user_message","text":self.text,"messageId":message,"clientMessageId":self.id});
        if !self.images.is_empty() {
            item["images"] = json!(self.images);
        }
        let mut event = json!({"type":"timeline","turnId":turn,"item":item});
        if let Some(provider_message) = provider_message {
            event["providerMessageId"] = json!(provider_message);
        }
        event
    }
}

fn text_input(text: &str, format: Format) -> Value {
    if format == Format::Codex {
        json!({"type":"text","text":text,"text_elements":[]})
    } else {
        json!({"type":"text","text":text})
    }
}

fn nonempty(value: &Value) -> Option<&str> {
    value
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

fn attachment_text(attachment: &Value) -> DaemonResult<String> {
    match attachment["type"].as_str() {
        Some("text") => Ok(attachment["text"].as_str().unwrap_or_default().to_owned()),
        Some("forge_change_request" | "forge_issue") => {
            let (forge, change, prefix) = match attachment["forge"].as_str() {
                Some("github") => ("GitHub", "PR", "#"),
                Some("gitlab") => ("GitLab", "MR", "!"),
                Some("bitbucket") => ("Bitbucket", "PR", "#"),
                Some("azure-devops") => ("Azure DevOps", "PR", "#"),
                _ => ("Git", "Change request", "#"),
            };
            let issue = attachment["type"] == "forge_issue";
            let number_prefix = if issue { "#" } else { prefix };
            let number = attachment["number"].as_u64().unwrap_or_default();
            let kind = if issue { "Issue" } else { change };
            let title = attachment["title"].as_str().unwrap_or_default();
            let link = attachment["url"].as_str().unwrap_or_default();
            let mut text = format!("{forge} {kind} {number_prefix}{number}: {title}\n{link}");
            for (key, label) in [
                ("projectPath", "Project"),
                ("baseRefName", "Base"),
                ("headRefName", "Head"),
            ] {
                if let Some(value) = nonempty(&attachment[key]) {
                    text.push_str(&format!("\n{label}: {value}"));
                }
            }
            if let Some(body) = nonempty(&attachment["body"]) {
                text.push_str("\n\n");
                text.push_str(body);
            }
            Ok(text)
        }
        Some("review") => Ok(review_attachment(attachment)),
        _ => Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemonAgents.prompt.attachmentFormat"
        ))),
    }
}

fn review_attachment(review: &Value) -> String {
    let mode = review["mode"].as_str().unwrap_or_default();
    let cwd = review["cwd"].as_str().unwrap_or_default();
    let mut text = format!("Stoa review attachment ({mode})\nCWD: {cwd}");
    if let Some(base) = nonempty(&review["baseRef"]) {
        text.push_str(&format!("\nBase: {base}"));
    }
    for (index, comment) in review["comments"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
    {
        let path = comment["filePath"].as_str().unwrap_or_default();
        let side = comment["side"].as_str().unwrap_or_default();
        let number = comment["lineNumber"].as_u64().unwrap_or_default();
        let body = comment["body"].as_str().unwrap_or_default();
        let context = &comment["context"];
        let heading = context["hunkHeader"].as_str().unwrap_or_default();
        text.push_str(&format!(
            "\n\nComment {}: {path}:{side}:{number}\n{body}\n{heading}",
            index + 1
        ));
        for line in context["lines"].as_array().into_iter().flatten() {
            let target = line == &context["targetLine"];
            let marker = match line["type"].as_str() {
                Some("add") => "+",
                Some("remove") => "-",
                _ => " ",
            };
            let number = |key: &str| {
                line[key]
                    .as_u64()
                    .map_or_else(String::new, |value| value.to_string())
            };
            let old = number("oldLineNumber");
            let new = number("newLineNumber");
            let content = line["content"].as_str().unwrap_or_default();
            let indent = if target { "> " } else { "  " };
            text.push_str(&format!("\n{indent}{old:>4} {new:>4} {marker}{content}"));
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_keeps_paths_and_records_images_without_storing_the_bytes_as_timeline_text() {
        let prompt = Prompt::read(&json!([
            {"text":" inspect ", "wireAttachments":[{"type":"uploaded_file","path":"/files/some file.txt"}],
                "images":[{"mimeType":"image/png","data":"AA=="}]},
            "client-id",
        ]), Format::Codex).unwrap();
        assert_eq!(prompt.input[0]["text"], "inspect\n/files/some file.txt");
        assert_eq!(prompt.input[1]["url"], "data:image/png;base64,AA==");
        let item = &prompt.event("turn", None)["item"];
        assert_eq!(item["clientMessageId"], "client-id");
        assert_eq!(item["images"][0], json!({"mimeType":"image/png"}));
    }

    #[test]
    fn claude_and_acp_send_the_same_prompt_intent_in_their_image_shapes() {
        let args = json!([{
            "text":"/check",
            "images":[{"mimeType":"image/png","data":"AQ=="}],
            "wireAttachments":[{"type":"text","text":"context"}],
        },"logical-message"]);
        let mut claude = Prompt::read(&args, Format::Claude).unwrap();
        assert_eq!(claude.slash_name(), Some("check"));
        claude.place_command_last();
        assert_eq!(claude.input[0]["source"]["media_type"], "image/png");
        assert_eq!(claude.input[2]["text"], "/check");
        assert_eq!(
            claude.event("turn", Some("native-message"))["providerMessageId"],
            "native-message"
        );
        let acp = Prompt::read(&args, Format::Acp).unwrap();
        assert_eq!(
            acp.input[1],
            json!({"type":"image","mimeType":"image/png","data":"AQ=="})
        );
    }
}
