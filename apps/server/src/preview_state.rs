use crate::{AppError, AppResult, panes::PaneLocation};
use stoa_domain::{DaemonId, PaneId};
use stoa_protocol::PaneStructure;

pub(crate) async fn authorize<'e>(
    executor: impl sqlx::SqliteExecutor<'e>,
    daemon: DaemonId,
    pane: PaneId,
) -> AppResult<bool> {
    let location = PaneLocation::load(executor, pane).await?;
    if location.daemon_id()? != daemon {
        return Err(AppError::NotFound);
    }
    match location.structure()? {
        PaneStructure::Browser { host_preview: true } => Ok(false),
        PaneStructure::Work {
            host_preview: true, ..
        } => Ok(true),
        _ => Err(AppError::NotFound),
    }
}
