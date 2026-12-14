use crate::error::{DaemonError, DaemonResult};
use sqlx::SqlitePool;
use stoa_protocol::{
    PREVIEW_COOKIE_BYTES, PREVIEW_COOKIE_CHANGES, PreviewCookie, PreviewStateAction,
    PreviewStateResponse,
};
use uuid::Uuid;

pub(crate) async fn apply(
    db: &SqlitePool,
    bundle: Uuid,
    action: PreviewStateAction,
) -> DaemonResult<PreviewStateResponse> {
    let bundle = bundle.to_string();
    match action {
        PreviewStateAction::GetAddress { .. } | PreviewStateAction::SetAddress { .. } => {
            Err(DaemonError::remote("sealed_preview_address_required"))
        }
        PreviewStateAction::ForgetPane { pane_id } => {
            forget_pane(db, pane_id).await?;
            Ok(PreviewStateResponse::Saved)
        }
        PreviewStateAction::GetCookies => cookies(db, &bundle).await,
        PreviewStateAction::UpdateCookies { cookies: changes } => {
            if changes.len() > PREVIEW_COOKIE_CHANGES {
                return Err(DaemonError::remote("Too many preview cookie changes"));
            }
            let now = crate::runtime::unix_time() as i64;
            let mut transaction = db.begin().await?;
            sqlx::query("DELETE FROM preview_cookies WHERE expires_at <= ?")
                .bind(now)
                .execute(&mut *transaction)
                .await?;
            for cookie in changes {
                if cookie.expires_at <= now {
                    sqlx::query(
                        "DELETE FROM preview_cookies WHERE bundle_id = ? AND port = ? AND name = ? AND path = ?",
                    )
                    .bind(&bundle)
                    .bind(cookie.port)
                    .bind(&cookie.name)
                    .bind(&cookie.path)
                    .execute(&mut *transaction)
                    .await?;
                } else {
                    let encoded = serde_json::to_string(&cookie)
                        .map_err(|_| DaemonError::remote("Could not encode preview cookie"))?;
                    if encoded.len() > PREVIEW_COOKIE_BYTES {
                        return Err(DaemonError::remote("Preview cookie is too large"));
                    }
                    sqlx::query(
                        "INSERT OR REPLACE INTO preview_cookies
                            (bundle_id, port, name, path, expires_at, cookie_json)
                         VALUES (?, ?, ?, ?, ?, ?)",
                    )
                    .bind(&bundle)
                    .bind(cookie.port)
                    .bind(&cookie.name)
                    .bind(&cookie.path)
                    .bind(cookie.expires_at)
                    .bind(encoded)
                    .execute(&mut *transaction)
                    .await?;
                }
            }
            sqlx::query(
                "DELETE FROM preview_cookies WHERE rowid IN (
                    SELECT rowid FROM preview_cookies WHERE bundle_id = ?
                    ORDER BY rowid DESC LIMIT -1 OFFSET 128)",
            )
            .bind(&bundle)
            .execute(&mut *transaction)
            .await?;
            transaction.commit().await?;
            cookies(db, &bundle).await
        }
    }
}

async fn read_address(
    db: &SqlitePool,
    bundle: Uuid,
    pane_id: stoa_domain::PaneId,
) -> DaemonResult<Option<String>> {
    Ok(sqlx::query_scalar(
        "SELECT address FROM preview_addresses
                 WHERE bundle_id = ? AND pane_id = ? AND updated_at > unixepoch() - 2592000",
    )
    .bind(bundle.to_string())
    .bind(pane_id.to_string())
    .fetch_optional(db)
    .await?)
}

async fn save_address(
    db: &SqlitePool,
    bundle: Uuid,
    pane_id: stoa_domain::PaneId,
    address: String,
) -> DaemonResult<()> {
    if address.len() > 8192 || address.is_empty() {
        return Err(DaemonError::remote("Invalid preview address"));
    }
    let mut transaction = db.begin().await?;
    sqlx::query(
                "INSERT INTO preview_addresses(bundle_id, pane_id, address, updated_at) VALUES (?, ?, ?, unixepoch())
                 ON CONFLICT(bundle_id, pane_id) DO UPDATE SET
                    address = excluded.address, updated_at = excluded.updated_at",
            )
            .bind(bundle.to_string())
            .bind(pane_id.to_string())
            .bind(address)
            .execute(&mut *transaction)
            .await?;
    sqlx::query(
        "DELETE FROM preview_addresses WHERE rowid IN (
                    SELECT rowid FROM preview_addresses WHERE bundle_id = ?
                    ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET 512)",
    )
    .bind(bundle.to_string())
    .execute(&mut *transaction)
    .await?;
    transaction.commit().await?;

    Ok(())
}

pub(crate) async fn apply_sealed_address(
    db: &SqlitePool,
    bundle: Uuid,
    pane: stoa_domain::PaneId,
    policy: stoa_protocol::PreviewAddressPolicy,
    action: Result<PreviewStateAction, serde_json::Error>,
) -> DaemonResult<serde_json::Value> {
    let normalize = |value| {
        stoa_protocol::normalize_preview_address(
            value,
            policy.files,
            policy.gateway_host.as_deref(),
        )
    };
    match action {
        Ok(PreviewStateAction::SetAddress { pane_id, address }) if pane_id == pane => {
            let address = normalize(&address).ok_or_else(|| {
                DaemonError::said(stoa_protocol::agent_text!("daemon.preview.checkAddress"))
            })?;
            save_address(db, bundle, pane_id, address).await?;
            Ok(serde_json::json!({"type": "saved"}))
        }
        Ok(PreviewStateAction::GetAddress { pane_id }) if pane_id == pane => {
            let address = read_address(db, bundle, pane_id).await?;
            Ok(
                serde_json::json!({"type": "address", "address": address.as_deref().and_then(normalize)}),
            )
        }
        _ => Err(DaemonError::said(stoa_protocol::agent_text!(
            "daemon.preview.wrongPane"
        ))),
    }
}

pub(crate) async fn forget_pane(db: &SqlitePool, pane_id: stoa_domain::PaneId) -> DaemonResult<()> {
    sqlx::query("DELETE FROM preview_addresses WHERE pane_id = ?")
        .bind(pane_id.to_string())
        .execute(db)
        .await?;
    Ok(())
}

async fn cookies(db: &SqlitePool, bundle: &str) -> DaemonResult<PreviewStateResponse> {
    let rows: Vec<String> = sqlx::query_scalar(
        "SELECT cookie_json FROM preview_cookies WHERE bundle_id = ? AND expires_at > ?",
    )
    .bind(bundle)
    .bind(crate::runtime::unix_time() as i64)
    .fetch_all(db)
    .await?;
    let cookies = rows
        .iter()
        .map(|row| serde_json::from_str::<PreviewCookie>(row))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| DaemonError::remote("Could not decode preview cookies"))?;
    Ok(PreviewStateResponse::Cookies { cookies })
}

#[cfg(test)]
mod tests {
    use super::*;
    use stoa_domain::PaneId;
    use stoa_protocol::PreviewSameSite;

    #[tokio::test]
    async fn stores_addresses_and_cookies_across_restart_and_isolates_people() {
        let root = std::env::temp_dir().join(format!("stoa-preview-{}", Uuid::new_v4()));
        let path = root.join("stoa.db");
        let db = crate::db::connect(&path).await.unwrap();
        let person = Uuid::new_v4();
        let other = Uuid::new_v4();
        let pane_id = PaneId::new();
        let address = "http://localhost:5173/dashboard".to_owned();
        let mut cookie = PreviewCookie {
            port: 5173,
            name: "session".into(),
            value: "private".into(),
            path: "/".into(),
            secure: true,
            same_site: PreviewSameSite::Lax,
            expires_at: crate::runtime::unix_time() as i64 + 3600,
        };

        save_address(&db, person, pane_id, address.clone())
            .await
            .unwrap();
        apply(
            &db,
            person,
            PreviewStateAction::UpdateCookies {
                cookies: vec![cookie.clone()],
            },
        )
        .await
        .unwrap();
        db.close().await;
        let db = crate::db::connect(&path).await.unwrap();
        assert_eq!(
            read_address(&db, person, pane_id).await.unwrap(),
            Some(address)
        );
        assert_eq!(read_address(&db, other, pane_id).await.unwrap(), None);
        assert_eq!(
            apply(&db, other, PreviewStateAction::GetCookies)
                .await
                .unwrap(),
            PreviewStateResponse::Cookies { cookies: vec![] }
        );
        assert_eq!(
            apply(&db, person, PreviewStateAction::GetCookies)
                .await
                .unwrap(),
            PreviewStateResponse::Cookies {
                cookies: vec![cookie.clone()]
            }
        );
        forget_pane(&db, pane_id).await.unwrap();
        assert_eq!(read_address(&db, person, pane_id).await.unwrap(), None,);
        cookie.expires_at = 0;
        assert_eq!(
            apply(
                &db,
                person,
                PreviewStateAction::UpdateCookies {
                    cookies: vec![cookie]
                }
            )
            .await
            .unwrap(),
            PreviewStateResponse::Cookies { cookies: vec![] },
        );
        db.close().await;
        std::fs::remove_dir_all(root).unwrap();
    }
}
