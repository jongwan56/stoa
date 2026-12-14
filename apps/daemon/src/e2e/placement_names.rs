//! Default labels shared with the Web through the placement-name test vectors.
use stoa_domain::PaneContent;

pub(super) fn default_workspace_name(forked: bool, position: u32) -> String {
    if forked {
        "Fork".into()
    } else {
        format!("Workspace {}", u64::from(position) + 1)
    }
}

pub(super) fn default_tab_name(forked: bool, first: Option<&PaneContent>) -> String {
    if forked {
        return "Fork".into();
    }
    match first {
        None | Some(PaneContent::Terminal) => "Terminal".into(),
        Some(PaneContent::Git { .. }) => "Git".into(),
        Some(PaneContent::Browser { .. }) => stoa_text::text!("daemon.pane.kind.browser"),
        Some(PaneContent::SubagentProjection { .. }) => "Subagent".into(),
        Some(PaneContent::RootAgent { provider, .. }) if provider.is_empty() => "Agent".into(),
        Some(PaneContent::RootAgent { provider, .. }) => provider.clone(),
        Some(PaneContent::Work {
            provider, target, ..
        }) => match target["kind"].as_str() {
            Some("file") => target["path"]
                .as_str()
                .and_then(|path| path.rsplit(['/', '\\']).next())
                .filter(|file| !file.is_empty())
                .unwrap_or("File")
                .into(),
            Some("draft") if target["newAgent"] == true && !provider.is_empty() => provider.clone(),
            Some("draft") => "Fork".into(),
            _ => "Files".into(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_daemon_and_web_use_the_same_placement_label_vectors() {
        #[derive(serde::Deserialize)]
        struct Case {
            forked: bool,
            position: u32,
            first: Option<PaneContent>,
            workspace: String,
            tab: String,
        }
        let cases: Vec<Case> = serde_json::from_str(include_str!("placement-names.json")).unwrap();
        // The vectors name a Web preview in Korean.
        stoa_text::sync_scope(stoa_text::Language::Ko, || {
            for case in cases {
                assert_eq!(
                    default_workspace_name(case.forked, case.position),
                    case.workspace
                );
                assert_eq!(default_tab_name(case.forked, case.first.as_ref()), case.tab);
            }
        });
    }
}
