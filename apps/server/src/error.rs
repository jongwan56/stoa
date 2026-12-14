use axum::{
    Json,
    http::{HeaderValue, StatusCode, header},
    response::IntoResponse,
};
use stoa_protocol::ErrorResponse;
use thiserror::Error;

pub type AppResult<T> = Result<T, AppError>;

#[derive(Debug, Error)]
pub enum AppError {
    #[error("configuration error: {0}")]
    Configuration(String),
    #[error("database error")]
    Database(#[from] sqlx::Error),
    #[error("database migration error")]
    Migration(#[from] sqlx::migrate::MigrateError),
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("authentication required")]
    Unauthorized,
    #[error("forbidden")]
    Forbidden,
    #[error("not found")]
    NotFound,
    #[error("Workspace not found")]
    WorkspaceNotFound,
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("Host request failed")]
    HostFailure {
        daemon: stoa_domain::DaemonId,
        request_id: uuid::Uuid,
        code: stoa_protocol::HostControlErrorCode,
        detail: Option<crate::key_delivery::CheckedActiveSealed>,
    },
    #[error("Web build reload required")]
    ReloadRequired,
    #[error("browser session device changed")]
    DeviceChanged,
    #[error("Host pairing rejected")]
    PairingRejected,
    #[error("device invitation receipt invalidated")]
    RedemptionInvalidated,
    #[error("Host key membership changed")]
    MembershipChanged,
    #[error("Host key generation changed")]
    KeyGenerationStale,
    #[error("Host key rotation is in progress")]
    KeyRotating,
    /// A Host invitation would bring in a new person, who has to give a name first.
    #[error("person name required")]
    PersonNameRequired,
    /// A client that failed to log in too often must wait this long before trying again.
    #[error("too many login attempts")]
    TooManyLoginAttempts { retry_after: std::time::Duration },
    /// A client or relayed Server asked more often than this Server allows; it may ask again after
    /// `retry_after`.
    #[error("too many requests")]
    TooManyRequests { retry_after: std::time::Duration },
    /// The Server's operator set `STOA_HOST_REGISTRATION=closed`.
    #[error("Host registration closed")]
    HostRegistrationClosed,
    /// The Server admits new Hosts by approval, which this Daemon cannot wait for.
    #[error("Daemon cannot wait for approval")]
    HostApprovalUnsupported,
    /// An empty Server registers its first Host under approval only with its setup code, which
    /// the request left out (a Daemon too old to send one, or a person who gave none).
    #[error("setup code required")]
    SetupCodeRequired,
    /// The setup code is not the one the Server printed last.
    #[error("setup code invalid")]
    SetupCodeInvalid,
    #[error("internal error")]
    Internal(String),
}

/// Whole seconds for `Retry-After`, never zero.
fn retry_after_seconds(wait: std::time::Duration) -> u64 {
    (wait.as_secs() + u64::from(wait.subsec_nanos() > 0)).max(1)
}

impl AppError {
    pub fn configuration(message: impl Into<String>) -> Self {
        Self::Configuration(message.into())
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::InvalidRequest(message.into())
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::Internal(message.into())
    }

    fn response_parts(&self) -> (StatusCode, &'static str, String) {
        match self {
            Self::Configuration(_) | Self::Internal(_) | Self::Database(_) | Self::Migration(_) => {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    stoa_text::text!("server.errors.internal"),
                )
            }
            Self::InvalidRequest(message) => {
                (StatusCode::BAD_REQUEST, "invalid_request", message.clone())
            }
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                stoa_text::text!("server.errors.unauthorized"),
            ),
            Self::Forbidden => (
                StatusCode::FORBIDDEN,
                "forbidden",
                stoa_text::text!("server.errors.forbidden"),
            ),
            Self::NotFound => (
                StatusCode::NOT_FOUND,
                "not_found",
                stoa_text::text!("server.errors.notFound"),
            ),
            Self::WorkspaceNotFound => (
                StatusCode::NOT_FOUND,
                "workspace_not_found",
                stoa_text::text!("server.errors.workspaceNotFound"),
            ),
            Self::Conflict(message) => (StatusCode::CONFLICT, "conflict", message.clone()),
            Self::HostFailure { code, .. } => {
                use stoa_protocol::HostControlErrorCode::*;
                let (code, message) = match code {
                    PaneDirectoryUnavailable => (
                        "pane_directory_unavailable",
                        stoa_text::text!("server.errors.paneDirectoryUnavailable"),
                    ),
                    GitRepositoryMissing => (
                        "git_repository_missing",
                        stoa_text::text!("server.errors.gitRepositoryMissing"),
                    ),
                    ForceMoveFailed => (
                        "force_move_failed",
                        stoa_text::text!("server.errors.forceMoveFailed"),
                    ),
                };
                (StatusCode::CONFLICT, code, message)
            }
            Self::ReloadRequired => (
                StatusCode::CONFLICT,
                "reload_required",
                stoa_text::text!("server.errors.reloadRequired"),
            ),
            Self::DeviceChanged => (
                StatusCode::CONFLICT,
                "device_changed",
                stoa_text::text!("server.errors.deviceChanged"),
            ),
            Self::PairingRejected => (
                StatusCode::GONE,
                "pairing_rejected",
                stoa_text::text!("server.errors.pairingRejected"),
            ),
            Self::RedemptionInvalidated => (
                StatusCode::GONE,
                "redemption_invalidated",
                stoa_text::text!("server.errors.redemptionInvalidated"),
            ),
            Self::MembershipChanged => (
                StatusCode::CONFLICT,
                "membership_changed",
                stoa_text::text!("server.errors.membershipChanged"),
            ),
            Self::KeyGenerationStale => (
                StatusCode::CONFLICT,
                "key_generation_stale",
                stoa_text::text!("server.errors.keyGenerationStale"),
            ),
            Self::KeyRotating => (
                StatusCode::CONFLICT,
                "key_rotating",
                stoa_text::text!("server.errors.keyRotating"),
            ),
            Self::PersonNameRequired => (
                StatusCode::CONFLICT,
                "person_name_required",
                stoa_text::text!("server.errors.personNameRequired"),
            ),
            Self::TooManyLoginAttempts { retry_after } => {
                let seconds = retry_after_seconds(*retry_after);
                let message = if seconds < 60 {
                    stoa_text::text!("server.errors.tooManyLoginAttemptsSeconds", count = seconds)
                } else {
                    stoa_text::text!(
                        "server.errors.tooManyLoginAttemptsMinutes",
                        count = seconds.div_ceil(60)
                    )
                };
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    "too_many_login_attempts",
                    message,
                )
            }
            Self::TooManyRequests { retry_after } => {
                let seconds = retry_after_seconds(*retry_after);
                let message = if seconds < 60 {
                    stoa_text::text!("server.errors.tooManyRequestsSeconds", count = seconds)
                } else {
                    stoa_text::text!(
                        "server.errors.tooManyRequestsMinutes",
                        count = seconds.div_ceil(60)
                    )
                };
                (StatusCode::TOO_MANY_REQUESTS, "too_many_requests", message)
            }
            Self::HostRegistrationClosed => (
                StatusCode::FORBIDDEN,
                "host_registration_closed",
                stoa_text::text!("server.errors.hostRegistrationClosed"),
            ),
            Self::HostApprovalUnsupported => (
                StatusCode::CONFLICT,
                "host_approval_unsupported",
                stoa_text::text!("server.errors.hostApprovalUnsupported"),
            ),
            Self::SetupCodeRequired => (
                StatusCode::FORBIDDEN,
                "setup_code_required",
                stoa_text::text!("server.errors.setupCodeRequired"),
            ),
            Self::SetupCodeInvalid => (
                StatusCode::FORBIDDEN,
                "setup_code_invalid",
                stoa_text::text!("server.errors.setupCodeInvalid"),
            ),
        }
    }
}

/// Only classified codes enter operational logs/telemetry; SQL and bound values stay private.
#[derive(Clone)]
pub(crate) struct DatabaseFailureDetails {
    pub kind: &'static str,
}

pub(crate) fn database_error_kind(error: &sqlx::Error) -> &'static str {
    match error {
        sqlx::Error::Database(error) if error.code().as_deref() == Some("517") => {
            "sqliteBusySnapshot"
        }
        sqlx::Error::Database(error) => match error
            .code()
            .and_then(|s| s.parse::<i32>().ok())
            .map(|code| code & 255)
        {
            Some(5) => "sqliteBusy",
            Some(6) => "sqliteLocked",
            Some(13) => "sqliteFull",
            Some(19) => "sqliteConstraint",
            Some(8) => "sqliteReadOnly",
            Some(10) => "sqliteIo",
            _ => "database",
        },
        sqlx::Error::PoolTimedOut => "poolTimeout",
        sqlx::Error::PoolClosed => "poolClosed",
        sqlx::Error::Io(_) => "databaseIo",
        _ => "databaseOther",
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> axum::response::Response {
        let database_failure = if let Self::Database(error) = &self {
            Some(DatabaseFailureDetails {
                kind: database_error_kind(error),
            })
        } else {
            None
        };
        if matches!(
            self,
            Self::Configuration(_) | Self::Internal(_) | Self::Database(_) | Self::Migration(_)
        ) {
            tracing::error!(error = %self, database_kind = database_failure.as_ref().map(|d| d.kind), "request failed");
        }
        let (status, code, message) = self.response_parts();
        if let Self::HostFailure {
            daemon,
            request_id,
            detail: Some(detail),
            ..
        } = &self
        {
            return detail.error_response(status, code, &message, *daemon, *request_id);
        }
        let mut response = (
            status,
            Json(ErrorResponse {
                code: code.into(),
                message,
            }),
        )
            .into_response();
        if let Self::TooManyLoginAttempts { retry_after } | Self::TooManyRequests { retry_after } =
            self
        {
            response.headers_mut().insert(
                header::RETRY_AFTER,
                HeaderValue::from(retry_after_seconds(retry_after)),
            );
        }
        if let Some(details) = database_failure {
            response.extensions_mut().insert(details);
        }
        response
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn database_error_classification_excludes_private_details_from_response() {
        let pool = crate::tests::harness::database().await;
        let error = sqlx::query("SELECT * FROM private_table_name_should_not_leak")
            .execute(&pool)
            .await
            .unwrap_err();
        let response = AppError::Database(error).into_response();
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(
            response
                .extensions()
                .get::<DatabaseFailureDetails>()
                .unwrap()
                .kind,
            "database"
        );
        let body = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        assert!(!String::from_utf8_lossy(&body).contains("private_table_name"));
        assert_eq!(
            database_error_kind(&sqlx::Error::PoolTimedOut),
            "poolTimeout"
        );
    }
}
