use std::{borrow::Cow, fmt};

use stoa_protocol::AgentText;
use thiserror::Error;

use crate::agent_host::wire::HostErrorCode;

pub type DaemonResult<T> = Result<T, DaemonError>;

/// What an error tells a person: a sentence of the Host's catalogs, rendered in the language of
/// the work in progress whenever it is shown and carried as its key to readers who each render it
/// in their own, or words no catalog holds (an agent's, the operating system's).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Message {
    Said(AgentText),
    Words(String),
}

impl Message {
    /// The sentence, when the message is one of the Host's.
    pub fn text(&self) -> Option<&AgentText> {
        match self {
            Self::Said(said) => Some(said),
            Self::Words(_) => None,
        }
    }
}

impl fmt::Display for Message {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Said(said) => formatter.write_str(&said.render()),
            Self::Words(words) => formatter.write_str(words),
        }
    }
}

impl From<String> for Message {
    fn from(words: String) -> Self {
        Self::Words(words)
    }
}

impl From<&str> for Message {
    fn from(words: &str) -> Self {
        Self::Words(words.to_owned())
    }
}

/// From `stoa_protocol::agent_text!`.
impl From<(String, AgentText)> for Message {
    fn from((_, said): (String, AgentText)) -> Self {
        Self::Said(said)
    }
}

#[derive(Debug, Error)]
pub enum DaemonError {
    /// Why an attached file cannot be sent, written for the person who attached it.
    #[error("{0}")]
    AttachmentInput(String),
    #[error("configuration error: {0}")]
    Configuration(String),
    /// Why a Pane's conversation cannot open until something changes.
    #[error("{0}")]
    HistoryUnavailable(Message),
    /// A sentence of the Host's catalogs, rendered in the language of the work in progress when it
    /// is shown. Its key travels with it to every reader who needs it (`DaemonError::text`).
    #[error("{}", .0.render())]
    Said(AgentText),
    /// The Pane's session is coming back; asking again shortly can succeed.
    #[error("{}", stoa_text::text!("daemon.errors.agentRecovering"))]
    AgentRecovering,
    /// The Agent Host refused a request, or ended a child, for a reason it names.
    #[error("{}", .0.text())]
    AgentHost(HostErrorCode),
    /// The running Agent Host is older than this Daemon can work with. Nothing can start or resume
    /// in it until it is replaced, so waiting for that is not a failure.
    #[error("{}", stoa_text::text!("daemon.agentHost.updateRequired"))]
    AgentHostUpdateRequired,
    /// A line from the agent was longer than the Daemon reads.
    #[error("{}", stoa_text::text!("daemon.agent.responseTooLarge"))]
    ResponseTooLarge,
    /// A request this Daemon does not know, usually from a page newer than it.
    #[error("{}", stoa_text::text!("daemon.agent.unsupportedRequest", method = .method))]
    UnsupportedRequest { method: String },
    #[error("{0}")]
    Remote(String),
    #[error("{}", .0.message)]
    ServerResponse(stoa_protocol::ErrorResponse),
    #[error(
        "Daemon is running; server/session recovery is still pending; the new version was retained"
    )]
    ReadinessPending,
    #[error("installation error: {0}")]
    Installation(String),
    #[error("server request failed: {0}")]
    Request(#[from] reqwest::Error),
    #[error("control connection failed: {0}")]
    WebSocket(#[from] tokio_tungstenite::tungstenite::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    /// Local I/O that failed while doing something a person asked for: what Stoa was doing,
    /// then the system's own text.
    #[error("{action}: {source}")]
    LocalIo {
        action: Cow<'static, str>,
        source: std::io::Error,
    },
    #[error("invalid stored data: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid URL: {0}")]
    Url(#[from] url::ParseError),
    #[error("local database error: {0}")]
    Database(#[from] sqlx::Error),
    #[error("local database migration error: {0}")]
    Migration(#[from] sqlx::migrate::MigrateError),
}

impl DaemonError {
    /// The text sent to a person across a Daemon boundary. `Display` is for diagnostics.
    pub fn user_message(&self) -> String {
        match self {
            Self::AttachmentInput(message)
            | Self::Configuration(message)
            | Self::Remote(message)
            | Self::Installation(message) => message.clone(),
            Self::ServerResponse(response) => response.message.clone(),
            Self::HistoryUnavailable(_)
            | Self::Said(_)
            | Self::AgentRecovering
            | Self::AgentHost(_)
            | Self::AgentHostUpdateRequired
            | Self::ResponseTooLarge
            | Self::UnsupportedRequest { .. }
            | Self::ReadinessPending
            | Self::LocalIo { .. } => self.to_string(),
            Self::Request(_) => stoa_text::text!("daemon.errors.serverRequest"),
            Self::WebSocket(_) => stoa_text::text!("daemon.errors.connection"),
            Self::Io(source) => source.to_string(),
            Self::Json(_) => stoa_text::text!("daemon.errors.data"),
            Self::Url(_) => stoa_text::text!("daemon.errors.url"),
            Self::Database(_) | Self::Migration(_) => stoa_text::text!("daemon.errors.localData"),
        }
    }

    /// The sentence `stoa_protocol::agent_text!` made, kept as its key and values.
    pub fn said((_, said): (String, AgentText)) -> Self {
        Self::Said(said)
    }

    /// An error that tells a person `message`: the Host's sentence, or someone else's words.
    pub fn from_message(message: Message) -> Self {
        match message {
            Message::Said(said) => Self::Said(said),
            Message::Words(words) => Self::Remote(words),
        }
    }

    /// What the error tells a person, as its sentence when it is one of the Host's.
    pub fn message(&self) -> Message {
        self.text()
            .map_or_else(|| Message::Words(self.user_message()), Message::Said)
    }

    /// The Host sentence `user_message` is, which a reader other than the one asking renders in
    /// their own language; `None` for anyone else's words.
    pub fn text(&self) -> Option<AgentText> {
        let key = |key: &str| {
            Some(AgentText {
                kind: key.to_owned(),
                params: Default::default(),
            })
        };
        match self {
            Self::Said(said) => Some(said.clone()),
            Self::HistoryUnavailable(message) => message.text().cloned(),
            Self::AgentRecovering => key("daemon.errors.agentRecovering"),
            Self::AgentHost(code) => key(match code {
                HostErrorCode::SessionNotRunning => "daemon.agentHost.sessionNotRunning",
                HostErrorCode::ProcessEnded => "daemon.agent.processEnded",
                HostErrorCode::InputTimedOut => "daemon.agent.inputTimedOut",
                HostErrorCode::InputClosed => "daemon.agentHost.inputClosed",
                HostErrorCode::InputTaskEnded => "daemon.agentHost.inputTaskEnded",
                HostErrorCode::TerminalNotFound => "daemon.agentHost.terminalNotFound",
                HostErrorCode::TerminalEnded => "daemon.agentHost.terminalEnded",
            }),
            Self::AgentHostUpdateRequired => key("daemon.agentHost.updateRequired"),
            Self::ResponseTooLarge => key("daemon.agent.responseTooLarge"),
            Self::UnsupportedRequest { method } => Some(AgentText {
                kind: "daemon.agent.unsupportedRequest".into(),
                params: [("method".to_owned(), method.clone())].into(),
            }),
            Self::Request(_) => key("daemon.errors.serverRequest"),
            Self::WebSocket(_) => key("daemon.errors.connection"),
            Self::Json(_) => key("daemon.errors.data"),
            Self::Url(_) => key("daemon.errors.url"),
            Self::Database(_) | Self::Migration(_) => key("daemon.errors.localData"),
            Self::AttachmentInput(_)
            | Self::Configuration(_)
            | Self::Remote(_)
            | Self::ServerResponse(_)
            | Self::ReadinessPending
            | Self::Installation(_)
            | Self::Io(_)
            | Self::LocalIo { .. } => None,
        }
    }

    pub fn configuration(message: impl Into<String>) -> Self {
        Self::Configuration(message.into())
    }

    pub fn installation(message: impl Into<String>) -> Self {
        Self::Installation(message.into())
    }

    pub fn remote(message: impl Into<String>) -> Self {
        Self::Remote(message.into())
    }

    /// Names what Stoa was doing when local I/O failed; other errors stay as they are.
    pub fn during(self, action: impl Into<Cow<'static, str>>) -> Self {
        match self {
            Self::Io(source) => Self::LocalIo {
                action: action.into(),
                source,
            },
            error => error,
        }
    }

    /// The operating system's error, whether or not Stoa named what it was doing.
    pub fn io(&self) -> Option<&std::io::Error> {
        match self {
            Self::Io(source) | Self::LocalIo { source, .. } => Some(source),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_error_preserves_the_daemon_message() {
        let error = DaemonError::remote("configuration error: agent CLI was not found");
        assert_eq!(
            error.to_string(),
            "configuration error: agent CLI was not found"
        );
    }

    /// An error in the Host's words names the sentence it shows, so a reader other than the one
    /// asking reads the same sentence in their own language; anyone else's words name none.
    #[test]
    fn a_host_sentence_error_names_the_sentence_it_shows() {
        let errors = || {
            [
                DaemonError::said(stoa_protocol::agent_text!(
                    "daemonAgents.acp.resumeFailed",
                    message = "expired"
                )),
                DaemonError::HistoryUnavailable(
                    stoa_protocol::agent_text!("daemonAgents.acp.resumeUnsupported").into(),
                ),
                DaemonError::AgentRecovering,
                DaemonError::AgentHostUpdateRequired,
                DaemonError::ResponseTooLarge,
                DaemonError::UnsupportedRequest {
                    method: "review".into(),
                },
                DaemonError::Json(serde_json::from_str::<()>("x").unwrap_err()),
                DaemonError::AgentHost(HostErrorCode::SessionNotRunning),
                DaemonError::AgentHost(HostErrorCode::ProcessEnded),
                DaemonError::AgentHost(HostErrorCode::InputTimedOut),
                DaemonError::AgentHost(HostErrorCode::InputClosed),
                DaemonError::AgentHost(HostErrorCode::InputTaskEnded),
                DaemonError::AgentHost(HostErrorCode::TerminalNotFound),
                DaemonError::AgentHost(HostErrorCode::TerminalEnded),
            ]
        };
        for language in stoa_text::Language::ALL {
            stoa_text::sync_scope(language, || {
                for error in errors() {
                    let said = error.text().expect("a Host sentence");
                    assert_eq!(said.render(), error.user_message(), "{error:?}");
                }
            });
        }
        for words in [
            DaemonError::remote("API Error: 529 overloaded"),
            DaemonError::HistoryUnavailable("the agent's words".to_owned().into()),
        ] {
            assert_eq!(words.text(), None);
        }
    }

    /// A failed local operation says what Stoa was doing and keeps the system's own text; the
    /// operating system's error stays readable for callers that act on its kind.
    #[test]
    fn local_io_names_what_stoa_was_doing() {
        let action = stoa_text::text!("daemon.agentHost.unreachable");
        let error = DaemonError::from(std::io::Error::from_raw_os_error(2)).during(action.clone());
        assert_eq!(
            error.to_string(),
            format!("{action}: {}", std::io::Error::from_raw_os_error(2))
        );
        assert_eq!(
            error.io().map(std::io::Error::kind),
            Some(std::io::ErrorKind::NotFound)
        );
        let other = DaemonError::remote("The provider refused the request").during("ignored");
        assert_eq!(other.to_string(), "The provider refused the request");
    }
}
