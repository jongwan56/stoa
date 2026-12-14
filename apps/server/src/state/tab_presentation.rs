//! Presentation carried to a new Tab by a move, an archive restore, or a fresh placement.
use sqlx::SqliteConnection;
use stoa_domain::{LayoutNode, TabId, WorkspaceId};
use stoa_protocol::{Sealed, StoredIdentity};

use crate::{AppError, AppResult};

use super::stored_layout::sealed_column;

#[derive(Default)]
pub(crate) struct TabPresentation {
    pub name: Option<Sealed>,
    pub manual_title: Option<Sealed>,
    pub ai_title: Option<Sealed>,
    pub ai_description: Option<Sealed>,
    pub forked: bool,
}

impl TabPresentation {
    pub async fn load(db: &mut SqliteConnection, tab: TabId) -> AppResult<Self> {
        use sqlx::Row;
        let row = sqlx::query(
            "SELECT sealed_name, sealed_manual_title, sealed_ai_title, sealed_ai_description, forked
             FROM tabs WHERE id = ?",
        )
        .bind(tab.to_string())
        .fetch_optional(db)
        .await?
        .ok_or(AppError::NotFound)?;
        Ok(Self {
            name: sealed_column(&row, "sealed_name")?,
            manual_title: sealed_column(&row, "sealed_manual_title")?,
            ai_title: sealed_column(&row, "sealed_ai_title")?,
            ai_description: sealed_column(&row, "sealed_ai_description")?,
            forked: row.try_get("forked")?,
        })
    }

    pub fn from_archive(name: Option<Sealed>, identity: StoredIdentity, forked: bool) -> Self {
        Self {
            name,
            manual_title: identity.manual_title,
            ai_title: identity.ai_title,
            ai_description: identity.ai_description,
            forked,
        }
    }

    pub fn has_identity(&self) -> bool {
        self.manual_title.is_some() || self.ai_title.is_some() || self.ai_description.is_some()
    }

    pub async fn insert(
        &self,
        db: &mut SqliteConnection,
        workspace: WorkspaceId,
        tab: TabId,
        layout: &LayoutNode,
        recovery_origin: Option<&str>,
    ) -> AppResult<()> {
        let layout = serde_json::to_string(layout)
            .map_err(|_| AppError::internal("invalid initial Tab layout"))?;
        sqlx::query(
            "INSERT INTO tabs(id, workspace_id, sealed_name, sealed_manual_title,
                 sealed_ai_title, sealed_ai_description, forked, layout_json, recovery_origin,
                 position, revision)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
                 (SELECT COUNT(*) FROM tabs WHERE workspace_id = ?2), 0)",
        )
        .bind(tab.to_string())
        .bind(workspace.to_string())
        .bind(self.name.as_ref().map(Sealed::as_str))
        .bind(self.manual_title.as_ref().map(Sealed::as_str))
        .bind(self.ai_title.as_ref().map(Sealed::as_str))
        .bind(self.ai_description.as_ref().map(Sealed::as_str))
        .bind(self.forked)
        .bind(layout)
        .bind(recovery_origin)
        .execute(db)
        .await?;
        Ok(())
    }
}
