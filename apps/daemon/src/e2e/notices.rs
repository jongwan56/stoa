//! Assemble notification content at the Host and seal it for its recipients.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use stoa_protocol::{AgentAttentionReason, AgentDaemonMessage, AgentNotice, AndroidNoticeEnvelope};

use crate::{
    agent::AgentManager,
    e2e::{seal_value, sealed_push},
    error::DaemonResult,
};

pub(crate) fn preview(value: &str, limit: usize) -> String {
    let clean = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = clean.chars().filter(|c| !c.is_control());
    let mut result: String = chars.by_ref().take(limit).collect();
    if chars.next().is_some() && limit > 0 {
        result.pop();
        result.push('…');
    }
    result
}

pub(crate) async fn notice(
    manager: &AgentManager,
    event: &AgentDaemonMessage,
    api: &crate::api::ServerApi,
    credential: &str,
) -> DaemonResult<Option<AgentNotice>> {
    use AgentAttentionReason::*;
    let AgentDaemonMessage::Attention {
        pane_id,
        stream_epoch,
        runtime_sequence,
        reason,
        turn_id,
        request_id,
        timestamp,
        preview: detail,
    } = event
    else {
        return Ok(None);
    };
    let Some((generation, root)) = manager
        .relay_key()
        .active
        .filter(|_| !manager.relay_key().rotating)
    else {
        return Ok(None);
    };
    let key = match reason {
        Finished => turn_id
            .clone()
            .unwrap_or_else(|| format!("attention:{timestamp}")),
        Response => {
            let Some(id) = request_id else {
                return Ok(None);
            };
            format!("response:{id}")
        }
        Permission => {
            let Some(id) = request_id else {
                return Ok(None);
            };
            format!(
                "question:{}",
                serde_json::json!([turn_id.as_deref().unwrap_or_default(), id])
            )
        }
        Error => format!(
            "error:{}",
            serde_json::json!([turn_id.as_deref().unwrap_or(timestamp)])
        ),
    };
    let background = *reason == Finished && manager.notice_background(*pane_id).await;
    let Some(place) = api
        .notice_location(manager.relay_daemon_id(), credential, *pane_id)
        .await?
    else {
        return Ok(None);
    };
    use super::placement_names::{default_tab_name, default_workspace_name};

    let workspace_name = open_label(manager, &place.workspace, "workspace.name")?;
    let tab_name = open_label(manager, &place.tab, "tab.name")?;
    // An unnamed tab is named after its first Pane.
    let first = match place.first_tab_pane_id {
        Some(id) if tab_name.is_none() && !place.tab.forked => {
            manager.stored_pane_content(id).await.ok()
        }
        _ => None,
    };
    let native = open_title(
        manager,
        "identity.nativeTitle",
        place.pane.native_title.as_ref(),
    )?;
    let ai = open_title(manager, "identity.aiTitle", place.pane.ai_title.as_ref())?;
    let pane = open_title(
        manager,
        "identity.manualTitle",
        place.pane.manual_title.as_ref(),
    )?
    .or_else(|| {
        place
            .pane
            .native_title_named
            .then_some(native.clone())
            .flatten()
    })
    .or_else(|| {
        place
            .pane
            .ai_description
            .is_some()
            .then_some(ai.clone())
            .flatten()
    })
    .or(native)
    .or(ai);
    let host_profile = place
        .host_profile
        .as_ref()
        .map(|sealed| manager.open_stored::<stoa_protocol::HostProfile>("host.profile", sealed))
        .transpose()?;
    let detail = detail
        .as_deref()
        .map(|text| preview(text, 300))
        .filter(|s| !s.is_empty());
    // The notice in one language: Stoa's labels and default names in it, the agent's and the
    // person's words as they are.
    let words = |language| {
        stoa_text::sync_scope(language, || {
            let label = match reason {
                Finished if background => stoa_text::text!("daemon.notice.label.background"),
                Finished => stoa_text::text!("daemon.notice.label.finished"),
                Response => stoa_text::text!("daemon.notice.label.response"),
                Permission => stoa_text::text!("daemon.notice.label.permission"),
                Error => stoa_text::text!("daemon.notice.label.error"),
            };
            let workspace = workspace_name.clone().unwrap_or_else(|| {
                default_workspace_name(place.workspace.forked, place.workspace_position)
            });
            let tab = tab_name
                .clone()
                .unwrap_or_else(|| default_tab_name(place.tab.forked, first.as_ref()));
            let title = format!("{label} · {}", preview(pane.as_deref().unwrap_or(&tab), 48));
            let detail = detail.clone().unwrap_or_else(|| match reason {
                Finished if background => stoa_text::text!("daemon.notice.body.background"),
                Finished => stoa_text::text!("daemon.notice.body.finished"),
                Response => stoa_text::text!("daemon.notice.body.response"),
                Permission => stoa_text::text!("daemon.notice.body.permission"),
                Error => stoa_text::text!("daemon.notice.body.error"),
            });
            let mut location = vec![preview(&workspace, 48)];
            if pane.as_deref().is_some_and(|name| name != tab) {
                location.push(preview(&tab, 48));
            }
            if let Some(profile) = &host_profile {
                location.push(preview(&profile.name, 40));
            }
            let body = format!("{detail}\n{}", location.join(" · "));
            Words {
                title,
                body,
                workspace,
                tab,
            }
        })
    };
    let clear = host_contents(
        &words(stoa_text::Language::system()),
        stoa_text::Language::ALL.map(|language| (language, words(language))),
        background,
    );
    let host = seal_value(
        &root,
        manager.relay_daemon_id(),
        generation,
        "notice",
        &clear,
    )
    .map_err(|error| crate::error::DaemonError::configuration(error.to_string()))?;
    let identity = URL_SAFE_NO_PAD.encode(Sha256::digest(serde_json::to_vec(&(
        pane_id.to_string(),
        &key,
    ))?));
    let android = android_notices(manager.relay_database(), &identity, words, background).await?;
    Ok(Some(AgentNotice {
        pane_id: *pane_id,
        event_key: key,
        stream_epoch: *stream_epoch,
        runtime_sequence: *runtime_sequence,
        host,
        android,
    }))
}

/// A notice's words in one language.
struct Words {
    title: String,
    body: String,
    workspace: String,
    tab: String,
}

/// What the Host's clients open: the notice in the Host's language, and in every language so a
/// client shows it in its own. `quiet` marks an agent that goes on once its background work ends,
/// which every shell shows without sound.
fn host_contents(
    words: &Words,
    every: impl IntoIterator<Item = (stoa_text::Language, Words)>,
    quiet: bool,
) -> serde_json::Value {
    let languages: serde_json::Map<String, serde_json::Value> = every
        .into_iter()
        .map(|(language, words)| {
            (
                language.tag().to_owned(),
                serde_json::json!({
                    "title": words.title, "body": words.body,
                    "workspace": words.workspace, "tab": words.tab,
                }),
            )
        })
        .collect();
    serde_json::json!({
        "title": words.title, "body": words.body, "workspace": words.workspace,
        "tab": words.tab, "quiet": quiet, "languages": languages,
    })
}

/// The notice for each Android installation with a notification key, sealed to that key. Each
/// reads it in the language its app last told this Host.
async fn android_notices(
    database: &sqlx::SqlitePool,
    identity: &str,
    words: impl Fn(stoa_text::Language) -> Words,
    quiet: bool,
) -> DaemonResult<Vec<AndroidNoticeEnvelope>> {
    let targets: Vec<(String, Vec<u8>, String)> =
        sqlx::query_as("SELECT installation_id, key, language FROM e2e_notification_keys")
            .fetch_all(database)
            .await?;
    let mut pushes = std::collections::HashMap::new();
    for language in stoa_text::Language::ALL {
        pushes.insert(
            language,
            serde_json::to_vec(&push_contents(&words(language), quiet))?,
        );
    }
    Ok(targets
        .into_iter()
        .filter_map(|(installation, der, language)| {
            let installation_id = installation.parse().ok()?;
            let language = stoa_text::Language::parse(&language)?;
            let (sealed_key, sealed) =
                sealed_push::seal(&der, identity, &pushes[&language]).ok()?;
            Some(AndroidNoticeEnvelope {
                installation_id,
                sealed_key,
                sealed,
            })
        })
        .collect())
}

/// What one Android installation opens.
fn push_contents(words: &Words, quiet: bool) -> serde_json::Value {
    serde_json::json!({ "title": words.title, "body": words.body, "quiet": quiet })
}

fn open_title(
    manager: &AgentManager,
    purpose: &str,
    sealed: Option<&stoa_protocol::Sealed>,
) -> DaemonResult<Option<String>> {
    sealed
        .map(|value| manager.open_stored::<String>(purpose, value))
        .transpose()
        .map(|title| title.filter(|text| !text.is_empty()))
}

fn open_label(
    manager: &AgentManager,
    label: &stoa_protocol::NoticeLabel,
    purpose: &str,
) -> DaemonResult<Option<String>> {
    for (purpose, sealed) in [
        ("identity.manualTitle", label.manual_title.as_ref()),
        ("identity.aiTitle", label.title.as_ref()),
        (purpose, label.name.as_ref()),
    ] {
        if let Some(title) = open_title(manager, purpose, sealed)? {
            return Ok(Some(title));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use stoa_text::Language;

    use super::sealed_push;

    /// The Host's clients get the notice in every language and an Android installation in the
    /// language its app delivered with its notification key, or in the Host's when the app did
    /// not say; every recipient learns whether it is quiet.
    #[tokio::test]
    async fn every_recipient_reads_the_notice_in_its_language_and_learns_whether_it_is_quiet() {
        let words = |language| super::Words {
            title: stoa_text::text_in(language, "daemon.notice.label.finished", &[]),
            body: "Body".into(),
            workspace: "W".into(),
            tab: "T".into(),
        };
        assert_ne!(words(Language::Ko).title, words(Language::En).title);
        for quiet in [true, false] {
            let host = super::host_contents(
                &words(Language::system()),
                Language::ALL.map(|language| (language, words(language))),
                quiet,
            );
            assert_eq!(host["quiet"], quiet);
            assert_eq!(host["title"], words(Language::system()).title);
            for language in Language::ALL {
                assert_eq!(
                    host["languages"][language.tag()]["title"],
                    words(language).title
                );
            }

            let database = crate::db::test_pool().await;
            let mut installations = Vec::new();
            for delivered in ["ko", "en"] {
                let (private, public) = sealed_push::tests::key_pair();
                let installation_id = uuid::Uuid::now_v7();
                sqlx::query(
                    "INSERT INTO e2e_notification_keys (installation_id, device_id, key, language)
                     VALUES (?, ?, ?, ?)",
                )
                .bind(installation_id.to_string())
                .bind(uuid::Uuid::now_v7().to_string())
                .bind(sealed_push::notification_key(&public).unwrap())
                .bind(delivered)
                .execute(&database)
                .await
                .unwrap();
                let reads = Language::parse(delivered).unwrap();
                installations.push((installation_id, private, reads));
            }
            let android = super::android_notices(&database, "notice-1", words, quiet)
                .await
                .unwrap();
            assert_eq!(android.len(), installations.len());
            for (installation_id, private, reads) in installations {
                let envelope = android
                    .iter()
                    .find(|envelope| envelope.installation_id == installation_id)
                    .unwrap();
                let opened = sealed_push::tests::open(
                    private,
                    "notice-1",
                    &envelope.sealed_key,
                    &envelope.sealed,
                )
                .unwrap();
                let push: serde_json::Value = serde_json::from_slice(&opened).unwrap();
                assert_eq!(push["title"], words(reads).title, "{reads:?}");
                assert_eq!(push["quiet"], quiet);
            }
        }
    }
}
