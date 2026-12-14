//! Registry of durable values encrypted to a Host key. Enumeration, compare-and-swap
//! replacement and retirement use the same owner predicate and column for every site.
//! Identifiers and SQL expressions are constants from this module. Addresses from the wire
//! only select a registry entry and supply bound row coordinates.
use sqlx::SqliteConnection;
use stoa_protocol::{HostSealedAddress, HostSealedRecord, HostSealedUpdate, SealedTagBasis};

use crate::{AppError, AppResult};

struct Site {
    name: &'static str,
    purpose: Option<&'static str>,
    page: &'static str,
    replace: &'static str,
    contains: &'static str,
    discard: &'static str,
    tag_basis: Option<&'static str>,
    tag_contains: Option<&'static str>,
    reset: Option<&'static str>,
}

macro_rules! site {
    ($name:literal, $table:literal, $value:literal, $row:literal, $owner:literal, $purpose:expr, $discard:expr) => {
        Site {
            name: $name,
            reset: Some(concat!($discard, " (", $owner, ")")),
            purpose: $purpose,
            page: concat!(
                "SELECT ",
                $row,
                ", ",
                $value,
                ", NULL, NULL FROM ",
                $table,
                " AS record WHERE (",
                $owner,
                ") AND ",
                $value,
                " LIKE ?2 ORDER BY 1 LIMIT 16"
            ),
            replace: concat!(
                "UPDATE ",
                $table,
                " AS record SET ",
                $value,
                " = ?2 WHERE (",
                $owner,
                ") AND (",
                $row,
                ") = ?3 AND ",
                $value,
                " = ?4"
            ),
            discard: concat!(
                $discard,
                " (",
                $owner,
                ") AND (",
                $row,
                ") = ?2 AND ",
                $value,
                " = ?3"
            ),
            tag_basis: None,
            tag_contains: None,
            contains: concat!(
                "SELECT EXISTS(SELECT 1 FROM ",
                $table,
                " AS record WHERE (",
                $owner,
                ") AND ",
                $value,
                " LIKE ?2)"
            ),
        }
    };
}

macro_rules! workspace_site {
    ($name:literal, $value:literal, $purpose:literal) => {
        site!(
            $name,
            "workspaces",
            $value,
            "record.id",
            "record.daemon_id = ?1",
            Some($purpose),
            concat!("UPDATE workspaces AS record SET ", $value, " = NULL WHERE")
        )
    };
}

macro_rules! tab_site {
    ($name:literal, $value:literal, $purpose:literal) => {
        site!(
            $name, "tabs", $value, "record.id",
            "EXISTS(SELECT 1 FROM workspaces w WHERE w.id = record.workspace_id AND w.daemon_id = ?1)",
            Some($purpose), concat!("UPDATE tabs AS record SET ", $value, " = NULL WHERE")
        )
    };
}

macro_rules! pane_site {
    ($name:literal, $value:literal, $purpose:literal) => {
        site!(
            $name,
            "panes",
            $value,
            "record.id",
            "EXISTS(SELECT 1 FROM tabs t JOIN workspaces w ON w.id = t.workspace_id
                WHERE t.id = record.tab_id AND w.daemon_id = ?1)",
            Some($purpose),
            concat!("UPDATE panes AS record SET ", $value, " = NULL WHERE")
        )
    };
}

// One value a page, as for closed Pane contents: Pane contents can reach `MAX_SEALED_LEN`, and a
// query reads all its rows before the page budget applies.
const PANE_CONTENT: Site = Site {
    name: "paneContent",
    reset: None, // The containing Workspace is deleted during reset.
    purpose: Some("pane.content"),
    page: "SELECT p.id, p.sealed_content,
        CASE WHEN p.session_tag IS NOT NULL THEN 'session' WHEN p.subagent_tag IS NOT NULL THEN 'subagent' END,
        COALESCE(parent.recovery_origin, parent.id)
        FROM panes p JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
        LEFT JOIN panes parent ON parent.id = json_extract(p.structure_json, '$.parentPaneId')
        WHERE w.daemon_id = ?1 AND p.sealed_content LIKE ?2 ORDER BY p.id LIMIT 1",
    replace: "UPDATE panes AS record SET sealed_content = ?2,
        session_tag = CASE WHEN session_tag IS NOT NULL THEN ?5 END,
        subagent_tag = CASE WHEN subagent_tag IS NOT NULL THEN ?5 END
        WHERE record.id = ?3 AND record.sealed_content = ?4
          AND EXISTS (SELECT 1 FROM tabs t JOIN workspaces w ON w.id = t.workspace_id
                    WHERE t.id = record.tab_id AND w.daemon_id = ?1)",
    contains: "SELECT EXISTS(SELECT 1 FROM panes p
        JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
        WHERE w.daemon_id = ?1 AND p.sealed_content LIKE ?2)",
    discard: "UPDATE panes AS record SET sealed_content = NULL, session_tag = NULL, subagent_tag = NULL
        WHERE record.id = ?2 AND record.sealed_content = ?3 AND EXISTS (
            SELECT 1 FROM tabs t JOIN workspaces w ON w.id = t.workspace_id
            WHERE t.id = record.tab_id AND w.daemon_id = ?1)",
    tag_basis: Some("SELECT COALESCE(p.session_tag, p.subagent_tag) FROM panes p
        JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
        WHERE w.daemon_id = ?1 AND p.id = ?2 AND p.sealed_content = ?3"),
    tag_contains: Some("SELECT EXISTS(SELECT 1 FROM panes p
        JOIN tabs t ON t.id = p.tab_id JOIN workspaces w ON w.id = t.workspace_id
        WHERE w.daemon_id = ?1 AND (p.session_tag LIKE ?2 OR p.subagent_tag LIKE ?2))"),
};

macro_rules! closed_site {
    ($name:literal, $selector:literal, $purpose:literal, $tags:literal, $page_limit:literal) => {
        Site {
            name: $name,
            purpose: Some($purpose),
            reset: None, // The closedSummary site deletes the entire item.
            page: concat!(
                "SELECT json_array(record.id, j.fullkey), j.value,
                     CASE WHEN j.key = 'sealed' THEN CASE
                         WHEN json_extract(record.sealed_snapshot_json, j.path || '.sessionTag') IS NOT NULL THEN 'session'
                         WHEN json_extract(record.sealed_snapshot_json, j.path || '.subagentTag') IS NOT NULL THEN 'subagent'
                     END END,
                     CASE WHEN j.key = 'sealed' THEN
                        json_extract(record.sealed_snapshot_json, j.path || '.structure.parentPaneId')
                     END
                 FROM closed_items record, json_tree(record.sealed_snapshot_json) j
                 WHERE record.daemon_id = ?1 AND ", $selector,
                " AND j.type = 'text' AND j.value LIKE ?2 ORDER BY record.id, j.fullkey LIMIT ", $page_limit
            ),
            replace: concat!(
                "UPDATE closed_items AS record SET sealed_snapshot_json = (
                    SELECT CASE
                       WHEN j.key = 'sealed' AND json_extract(record.sealed_snapshot_json, j.path || '.sessionTag') IS NOT NULL
                        THEN json_set(record.sealed_snapshot_json, j.fullkey, ?2, j.path || '.sessionTag', ?5)
                       WHEN j.key = 'sealed' AND json_extract(record.sealed_snapshot_json, j.path || '.subagentTag') IS NOT NULL
                        THEN json_set(record.sealed_snapshot_json, j.fullkey, ?2, j.path || '.subagentTag', ?5)
                       ELSE json_set(record.sealed_snapshot_json, j.fullkey, ?2)
                    END FROM json_tree(record.sealed_snapshot_json) j WHERE ", $selector,
                    " AND j.fullkey = json_extract(?3, '$[1]') AND j.value = ?4)
                 WHERE record.daemon_id = ?1 AND record.id = json_extract(?3, '$[0]')"
            ),
            contains: concat!(
                "SELECT EXISTS(SELECT 1 FROM closed_items record, json_tree(record.sealed_snapshot_json) j
                    WHERE record.daemon_id = ?1 AND ", $selector, " AND j.value LIKE ?2)"
            ),
            discard: concat!(
                "DELETE FROM closed_items AS record
                 WHERE record.daemon_id = ?1 AND record.id = json_extract(?2, '$[0]') AND EXISTS (
                    SELECT 1 FROM json_tree(record.sealed_snapshot_json) j WHERE ", $selector,
                    " AND j.fullkey = json_extract(?2, '$[1]') AND j.value = ?3)"
            ),
            // Read on the same SQLite writer as the update. A disappearing/changed value is a
            // CAS miss. The address cannot select a path outside this site's registered fields.
            tag_basis: Some(concat!(
                "SELECT CASE WHEN j.key = 'sealed' THEN COALESCE(
                    json_extract(record.sealed_snapshot_json, j.path || '.sessionTag'),
                    json_extract(record.sealed_snapshot_json, j.path || '.subagentTag')) END
                 FROM closed_items record, json_tree(record.sealed_snapshot_json) j
                 WHERE record.daemon_id = ?1 AND record.id = json_extract(?2, '$[0]') AND ", $selector,
                " AND j.fullkey = json_extract(?2, '$[1]') AND j.value = ?3"
            )),
            tag_contains: if $tags {
                Some("SELECT EXISTS(SELECT 1 FROM closed_items record, json_tree(record.sealed_snapshot_json) j
                    WHERE record.daemon_id = ?1 AND j.key IN ('sessionTag', 'subagentTag') AND j.value LIKE ?2)")
            } else {
                None
            },
        }
    };
}

const SITES: &[Site] = &[
    // The delivery admission endpoint checks its individual RPC purposes.
    site!(
        "delivery",
        "host_deliveries",
        "sealed",
        "record.id",
        "record.daemon_id = ?1",
        None,
        "DELETE FROM host_deliveries AS record WHERE"
    ),
    site!(
        "notice",
        "agent_notification_contents",
        "sealed",
        "json_array(record.pane_id, record.event_key)",
        "record.recipient = 'host' AND EXISTS (
            SELECT 1 FROM panes p JOIN tabs t ON t.id = p.tab_id
            JOIN workspaces w ON w.id = t.workspace_id
            WHERE p.id = record.pane_id AND w.daemon_id = ?1)",
        Some("notice"),
        "DELETE FROM agent_notification_contents AS record WHERE"
    ),
    site!(
        "maintenanceDetail",
        "daemon_maintenance_operations",
        "detail",
        "record.operation_id",
        "record.daemon_id = ?1",
        Some("maintenance.detail"),
        "UPDATE daemon_maintenance_operations AS record SET detail = NULL WHERE"
    ),
    site!(
        "hostProfile",
        "daemons",
        "sealed_profile",
        "record.id",
        "record.id = ?1",
        Some("host.profile"),
        "UPDATE daemons AS record SET sealed_profile = NULL WHERE"
    ),
    workspace_site!("workspaceName", "sealed_name", "workspace.name"),
    workspace_site!(
        "workspaceManualTitle",
        "sealed_manual_title",
        "identity.manualTitle"
    ),
    workspace_site!("workspaceAiTitle", "sealed_ai_title", "identity.aiTitle"),
    workspace_site!(
        "workspaceAiDescription",
        "sealed_ai_description",
        "identity.aiDescription"
    ),
    tab_site!("tabName", "sealed_name", "tab.name"),
    tab_site!(
        "tabManualTitle",
        "sealed_manual_title",
        "identity.manualTitle"
    ),
    tab_site!("tabAiTitle", "sealed_ai_title", "identity.aiTitle"),
    tab_site!(
        "tabAiDescription",
        "sealed_ai_description",
        "identity.aiDescription"
    ),
    pane_site!(
        "paneManualTitle",
        "sealed_manual_title",
        "identity.manualTitle"
    ),
    pane_site!("paneAiTitle", "sealed_ai_title", "identity.aiTitle"),
    pane_site!(
        "paneAiDescription",
        "sealed_ai_description",
        "identity.aiDescription"
    ),
    pane_site!(
        "paneNativeTitle",
        "sealed_native_title",
        "identity.nativeTitle"
    ),
    PANE_CONTENT,
    pane_site!("paneRecoveryCwd", "sealed_recovery_cwd", "pane.recoveryCwd"),
    site!(
        "closedSummary",
        "closed_items",
        "sealed_summary",
        "record.id",
        "record.daemon_id = ?1",
        Some("closed.summary"),
        "DELETE FROM closed_items AS record WHERE"
    ),
    closed_site!(
        "closedWorkspaceName",
        "j.fullkey = '$.name'",
        "workspace.name",
        false,
        16
    ),
    closed_site!(
        "closedTabName",
        "j.key = 'name' AND j.path GLOB '$.tabs*'",
        "tab.name",
        false,
        16
    ),
    closed_site!(
        "closedAiTitle",
        "j.key = 'aiTitle'",
        "identity.aiTitle",
        false,
        16
    ),
    closed_site!(
        "closedAiDescription",
        "j.key = 'aiDescription'",
        "identity.aiDescription",
        false,
        16
    ),
    closed_site!(
        "closedManualTitle",
        "j.key = 'manualTitle'",
        "identity.manualTitle",
        false,
        16
    ),
    closed_site!(
        "closedNativeTitle",
        "j.key = 'nativeTitle'",
        "identity.nativeTitle",
        false,
        16
    ),
    closed_site!(
        "closedRecoveryCwd",
        "j.key = 'recoveryCwd'",
        "pane.recoveryCwd",
        false,
        16
    ),
    closed_site!(
        "closedPaneContent",
        "j.key = 'sealed'",
        "pane.content",
        true,
        1
    ),
];

/// Durable Host content that can be returned to a currently authorized client.
#[derive(Clone, Copy)]
pub(crate) enum ClientSite {
    Notice,
    MaintenanceDetail,
    AiTitle,
    AiDescription,
    ManualTitle,
    NativeTitle,
    HostProfile,
    WorkspaceName,
    TabName,
    PaneContent,
    ClosedSummary,
}

impl ClientSite {
    pub(crate) fn accepts(self, value: &stoa_protocol::Sealed) -> bool {
        let name = match self {
            Self::Notice => "notice",
            Self::MaintenanceDetail => "maintenanceDetail",
            Self::AiTitle => "paneAiTitle",
            Self::AiDescription => "paneAiDescription",
            Self::ManualTitle => "paneManualTitle",
            Self::NativeTitle => "paneNativeTitle",
            Self::HostProfile => "hostProfile",
            Self::WorkspaceName => "workspaceName",
            Self::TabName => "tabName",
            Self::PaneContent => "paneContent",
            Self::ClosedSummary => "closedSummary",
        };
        SITES
            .iter()
            .any(|site| site.name == name && site.purpose == Some(value.parts().1))
    }
}

fn prefix(generation: u32) -> String {
    format!("e1.{generation}.%")
}

/// The sealed bytes a page stops adding values after. It always carries at least one value, so a
/// single larger value comes alone.
const PAGE_BYTES: usize = 512 * 1024;

/// Up to 16 values of each site still sealed to `generation`, until they reach [`PAGE_BYTES`].
pub(crate) async fn page(
    connection: &mut SqliteConnection,
    host: &str,
    generation: u32,
) -> AppResult<Vec<HostSealedRecord>> {
    let mut records = Vec::new();
    let mut bytes = 0;
    'sites: for site in SITES {
        let before = records.len();
        loop {
            let rows: Vec<(String, String, Option<String>, Option<String>)> =
                sqlx::query_as(site.page)
                    .bind(host)
                    .bind(prefix(generation))
                    .fetch_all(&mut *connection)
                    .await?;
            if rows.is_empty() {
                break;
            }
            for (row, value, tag, parent) in rows {
                let Ok(sealed) = stoa_protocol::Sealed::try_from(value.clone()) else {
                    discard_value(connection, site, host, &row, &value).await?;
                    tracing::warn!(
                        code = "sealed_record_invalid",
                        "Discarding malformed Host record"
                    );
                    continue;
                };
                if !records.is_empty() && bytes + value.len() > PAGE_BYTES {
                    break 'sites;
                }
                bytes += value.len();
                let tag_basis = match (tag.as_deref(), parent) {
                    (None, _) => None,
                    (Some("session"), _) => Some(SealedTagBasis::Session),
                    (Some("subagent"), Some(parent)) => Some(SealedTagBasis::Subagent {
                        parent_pane_id: parent
                            .parse()
                            .map_err(|_| AppError::internal("invalid sealed tag parent"))?,
                    }),
                    _ => return Err(AppError::internal("invalid sealed tag basis")),
                };
                records.push(HostSealedRecord {
                    address: HostSealedAddress {
                        site: site.name.to_owned(),
                        row,
                    },
                    sealed,
                    tag_basis,
                });
            }
            if records.len() > before {
                break;
            }
        }
    }
    Ok(records)
}

pub(crate) async fn replace(
    connection: &mut SqliteConnection,
    host: &str,
    request: &HostSealedUpdate,
) -> AppResult<()> {
    let site = SITES
        .iter()
        .find(|site| site.name == request.address.site)
        .ok_or_else(|| AppError::invalid("unknown sealed storage site"))?;
    if site
        .purpose
        .is_some_and(|purpose| purpose != request.sealed.parts().1)
    {
        return Err(AppError::invalid("invalid purpose for sealed storage site"));
    }
    let query = sqlx::query(site.replace)
        .bind(host)
        .bind(request.sealed.as_str())
        .bind(&request.address.row)
        .bind(request.previous.as_str());
    let query = if let Some(basis) = site.tag_basis {
        let previous: Option<Option<String>> = sqlx::query_scalar(basis)
            .bind(host)
            .bind(&request.address.row)
            .bind(request.previous.as_str())
            .fetch_optional(&mut *connection)
            .await?;
        let Some(previous) = previous else {
            return Ok(());
        };
        if previous.is_some() != request.tag.is_some()
            || request
                .tag
                .as_ref()
                .is_some_and(|tag| tag.generation() != request.sealed.parts().0)
        {
            return Err(AppError::invalid("invalid replacement tag"));
        }
        if let (Some(previous), Some(tag)) = (previous, &request.tag) {
            crate::stored_agents::link_tags(connection, host, &previous, tag.as_str()).await?;
        }
        query.bind(request.tag.as_ref().map(stoa_protocol::SealedTag::as_str))
    } else {
        if request.tag.is_some() {
            return Err(AppError::invalid("unexpected replacement tag"));
        }
        query
    };
    query.execute(connection).await?;
    Ok(())
}

pub(crate) async fn contains_generation(
    connection: &mut SqliteConnection,
    host: &str,
    generation: u32,
) -> AppResult<bool> {
    for site in SITES {
        let found: bool = sqlx::query_scalar(site.contains)
            .bind(host)
            .bind(prefix(generation))
            .fetch_one(&mut *connection)
            .await?;
        if found {
            return Ok(true);
        }
        if let Some(rule) = site.tag_contains
            && sqlx::query_scalar::<_, bool>(rule)
                .bind(host)
                .bind(format!("t1.{generation}.%"))
                .fetch_one(&mut *connection)
                .await?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) async fn discard(
    connection: &mut SqliteConnection,
    host: &str,
    record: &HostSealedRecord,
) -> AppResult<()> {
    let site = SITES
        .iter()
        .find(|site| site.name == record.address.site)
        .ok_or_else(|| AppError::invalid("unknown sealed storage site"))?;
    discard_value(
        connection,
        site,
        host,
        &record.address.row,
        record.sealed.as_str(),
    )
    .await
}

async fn discard_value(
    connection: &mut SqliteConnection,
    site: &Site,
    host: &str,
    row: &str,
    sealed: &str,
) -> AppResult<()> {
    sqlx::query(site.discard)
        .bind(host)
        .bind(row)
        .bind(sealed)
        .execute(connection)
        .await?;
    Ok(())
}

/// Clears the locations not removed by deleting the Host's Workspace rows and key state.
pub(crate) async fn reset_values(connection: &mut SqliteConnection, host: &str) -> AppResult<()> {
    for sql in SITES.iter().filter_map(|site| site.reset).chain([
        "DELETE FROM daemon_maintenance_operations WHERE daemon_id = ?",
        "DELETE FROM change_log WHERE EXISTS (SELECT 1 FROM json_tree(batch_json) WHERE atom = ?)",
    ]) {
        sqlx::query(sql)
            .bind(host)
            .execute(&mut *connection)
            .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sealed_http_replacement_takes_one_value_or_an_all_or_nothing_batch() {
        use crate::tests::harness;
        use axum::http::{StatusCode, header};
        use tower::ServiceExt;
        let pool = harness::database().await;
        let host = harness::add_host_with_credential(&pool, "large-reseal-daemon").await;
        let mut panes = Vec::new();
        for name in ["Large", "First", "Second"] {
            panes.push(harness::add_workspace(&pool, host, name).await.2);
        }
        // Pages go in row order, and the largest value comes first.
        panes.sort();
        for (generation, state) in [(1, "retiring"), (2, "active")] {
            sqlx::query("INSERT INTO host_key_generations (daemon_id,generation,state,removal_revision,previous_active,commitment,signature)
                 VALUES (?, ?, ?, 0, 0, 'fixture', 'fixture')")
                .bind(host.to_string()).bind(generation).bind(state).execute(&pool).await.unwrap();
        }
        let largest = |generation| {
            let prefix = format!("e1.{generation}.pane.content.");
            let encoded = (stoa_protocol::MAX_SEALED_LEN - prefix.len()) / 4 * 4;
            format!("{prefix}{}", "A".repeat(encoded))
                .try_into()
                .unwrap()
        };
        let small = |generation, purpose| -> stoa_protocol::Sealed {
            format!("e1.{generation}.{purpose}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
                .try_into()
                .unwrap()
        };
        let old: stoa_protocol::Sealed = largest(1);
        let new: stoa_protocol::Sealed = largest(2);
        for (pane, value) in
            panes
                .iter()
                .zip([&old, &small(1, "pane.content"), &small(1, "pane.content")])
        {
            sqlx::query("UPDATE panes SET structure_json = ?, sealed_content = ? WHERE id = ?")
                .bind(r#"{"type":"git"}"#)
                .bind(value.as_str())
                .bind(pane.to_string())
                .execute(&pool)
                .await
                .unwrap();
        }
        // A small value of a site paged after Pane contents.
        sqlx::query("UPDATE panes SET sealed_recovery_cwd = ? WHERE id = ?")
            .bind(small(1, "pane.recoveryCwd").as_str())
            .bind(panes[1].to_string())
            .execute(&pool)
            .await
            .unwrap();
        let paged = async || {
            let mut connection = pool.acquire().await.unwrap();
            page(&mut connection, &host.to_string(), 1)
                .await
                .unwrap()
                .into_iter()
                .map(|record| record.address.row)
                .collect::<Vec<_>>()
        };
        // A value over the page budget comes alone.
        assert_eq!(paged().await, [panes[0].to_string()]);
        let update = |pane: &stoa_domain::PaneId, previous: stoa_protocol::Sealed, sealed| {
            HostSealedUpdate {
                address: stoa_protocol::HostSealedAddress {
                    site: if previous.parts().1 == "pane.recoveryCwd" {
                        "paneRecoveryCwd"
                    } else {
                        "paneContent"
                    }
                    .into(),
                    row: pane.to_string(),
                },
                previous,
                sealed,
                tag: None,
            }
        };
        let app = crate::router(crate::AppState::new(pool.clone(), harness::config()));
        let post = async |body: serde_json::Value| {
            let mut request =
                harness::post_json(&format!("/api/daemons/{host}/sealed"), &body, None, None);
            request.headers_mut().insert(
                header::AUTHORIZATION,
                "Bearer large-reseal-daemon".parse().unwrap(),
            );
            app.clone().oneshot(request).await.unwrap().status()
        };
        // A large value goes in a batch of its own.
        let single = update(&panes[0], old, new.clone());
        assert_eq!(
            post(serde_json::json!([single])).await,
            StatusCode::NO_CONTENT
        );
        // A replacement outside an array is refused.
        assert_eq!(
            post(serde_json::json!(update(
                &panes[1],
                small(1, "pane.content"),
                small(2, "pane.content")
            )))
            .await,
            StatusCode::UNPROCESSABLE_ENTITY
        );
        let stored = async |pane: &stoa_domain::PaneId| -> (i64, bool) {
            sqlx::query_as(
                "SELECT length(sealed_content), sealed_content LIKE 'e1.2.%' FROM panes WHERE id = ?",
            )
            .bind(pane.to_string())
            .fetch_one(&pool)
            .await
            .unwrap()
        };
        assert_eq!(stored(&panes[0]).await, (new.as_str().len() as i64, true));
        // Small values share a page, which holds one Pane content.
        assert_eq!(paged().await, [panes[1].to_string(), panes[1].to_string()]);
        let first = update(
            &panes[1],
            small(1, "pane.content"),
            small(2, "pane.content"),
        );
        let wrong_purpose = update(&panes[2], small(1, "pane.content"), small(2, "tab.name"));
        assert_eq!(
            post(serde_json::json!([first, wrong_purpose])).await,
            StatusCode::BAD_REQUEST
        );
        assert!(
            !stored(&panes[1]).await.1,
            "a refused batch changes nothing"
        );
        assert_eq!(post(serde_json::json!([])).await, StatusCode::BAD_REQUEST);
        let second = update(
            &panes[2],
            small(1, "pane.content"),
            small(2, "pane.content"),
        );
        let recovery = update(
            &panes[1],
            small(1, "pane.recoveryCwd"),
            small(2, "pane.recoveryCwd"),
        );
        assert_eq!(
            post(serde_json::json!([first, second, recovery])).await,
            StatusCode::NO_CONTENT
        );
        assert!(stored(&panes[1]).await.1 && stored(&panes[2]).await.1);
        assert!(paged().await.is_empty());
    }

    #[tokio::test]
    async fn malformed_storage_and_failed_authentication_discard_only_the_exact_row() {
        let pool = crate::tests::harness::database().await;
        let host = crate::tests::harness::add_host(&pool).await;
        let token = "sealed-record-device";
        crate::tests::harness::add_device(&pool, token, &[host]).await;
        let host = host.to_string();
        let (device, bundle): (String, String) =
            sqlx::query_as("SELECT id, bundle_id FROM access_devices WHERE token_hash = ?")
                .bind(crate::crypto::token_hash(token))
                .fetch_one(&pool)
                .await
                .unwrap();
        let valid = "e1.1.rpc.introduce.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let replacement = "e1.2.rpc.introduce.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        for (id, sealed) in [
            ("bad-format", "e1.1.rpc.introduce.bad"),
            ("bad-tag", valid),
            ("valid-peer", valid),
        ] {
            sqlx::query("INSERT INTO host_deliveries(id, daemon_id, device_id, bundle_id, sealed) VALUES (?, ?, ?, ?, ?)")
                .bind(id).bind(&host).bind(&device).bind(&bundle).bind(sealed)
                .execute(&mut *tx).await.unwrap();
        }
        // Even a completely malformed first page must not hide the later valid records.
        for index in 0..16 {
            sqlx::query("INSERT INTO host_deliveries(id, daemon_id, device_id, bundle_id, sealed) VALUES (?, ?, ?, ?, ?)")
                .bind(format!("bad-format-{index}")).bind(&host).bind(&device).bind(&bundle)
                .bind("e1.1.rpc.introduce.bad").execute(&mut *tx).await.unwrap();
        }
        let records = page(&mut tx, &host, 1).await.unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].address.row, "bad-tag");
        discard(&mut tx, &host, &records[0]).await.unwrap();
        let update = HostSealedUpdate {
            address: records[1].address.clone(),
            previous: records[1].sealed.clone(),
            sealed: replacement.to_owned().try_into().unwrap(),
            tag: None,
        };
        replace(&mut tx, &host, &update).await.unwrap();
        discard(&mut tx, &host, &records[1]).await.unwrap();
        let remaining: Vec<String> = sqlx::query_scalar("SELECT sealed FROM host_deliveries")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
        assert_eq!(remaining, [replacement.to_owned()]);
        assert!(!contains_generation(&mut tx, &host, 1).await.unwrap());
    }
    #[tokio::test]
    async fn rotating_a_closed_pane_updates_its_tag_in_the_same_cas() {
        let pool = crate::tests::harness::database().await;
        let host = crate::tests::harness::add_host(&pool).await.to_string();
        let record = uuid::Uuid::new_v4().to_string();
        let previous = "e1.1.pane.content.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let next = "e1.2.pane.content.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let old_tag = "t1.1.AAAAAAAAAAAAAAAAAAAAAA";
        let new_tag = "t1.2.AAAAAAAAAAAAAAAAAAAAAA";
        let snapshot = serde_json::json!({
            "tabs": [{"panes": [{
                "content": {"structure": {"type":"rootAgent","sessionBound":true},
                    "sealed":previous,"sessionTag":old_tag,"subagentTag":null}
            }]}]
        });
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        sqlx::query(
            "INSERT INTO closed_items (id, kind, pane_count,
                    daemon_id, sealed_snapshot_json)
             VALUES (?, 'pane', 1, ?, ?)",
        )
        .bind(&record)
        .bind(&host)
        .bind(snapshot.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
        let values = page(&mut tx, &host, 1).await.unwrap();
        assert_eq!(values.len(), 1);
        assert_eq!(values[0].tag_basis, Some(SealedTagBasis::Session));
        assert!(contains_generation(&mut tx, &host, 1).await.unwrap());
        let mut update = HostSealedUpdate {
            address: values[0].address.clone(),
            previous: values[0].sealed.clone(),
            sealed: next.to_owned().try_into().unwrap(),
            tag: None,
        };
        assert!(replace(&mut tx, &host, &update).await.is_err());
        update.tag = Some(new_tag.to_owned().try_into().unwrap());
        replace(&mut tx, &host, &update).await.unwrap();
        assert!(!contains_generation(&mut tx, &host, 1).await.unwrap());
        let association: (String, String) = sqlx::query_as(
            "SELECT previous_tag, current_tag FROM pane_tag_aliases WHERE daemon_id = ?",
        )
        .bind(&host)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert_eq!(association, (old_tag.into(), new_tag.into()));
        let actual: String =
            sqlx::query_scalar("SELECT sealed_snapshot_json FROM closed_items WHERE id = ?")
                .bind(&record)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        let actual: serde_json::Value = serde_json::from_str(&actual).unwrap();
        assert_eq!(actual["tabs"][0]["panes"][0]["content"]["sealed"], next);
        assert_eq!(
            actual["tabs"][0]["panes"][0]["content"]["sessionTag"],
            new_tag
        );
        discard(&mut tx, &host, &values[0]).await.unwrap();
        assert!(contains_generation(&mut tx, &host, 2).await.unwrap());
        // Closed Pane contents come one a page, as they can reach the full sealed size bound.
        for _ in 0..2 {
            let snapshot = serde_json::json!({"tabs": [{"panes": [{"content": {
                "structure": {"type": "git"}, "sealed": previous,
                "sessionTag": null, "subagentTag": null
            }}]}]});
            sqlx::query(
                "INSERT INTO closed_items (id, kind, pane_count, daemon_id, sealed_snapshot_json)
                 VALUES (?, 'pane', 1, ?, ?)",
            )
            .bind(uuid::Uuid::new_v4().to_string())
            .bind(&host)
            .bind(snapshot.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        assert_eq!(page(&mut tx, &host, 1).await.unwrap().len(), 1);
    }
}
