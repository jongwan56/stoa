use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    str::FromStr,
    time::Duration,
};

use sqlx::{
    SqlitePool,
    migrate::Migrator,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions},
};

use crate::error::{AppError, AppResult};

/// Directory beside the database that holds a copy taken before each migration.
const PRE_MIGRATION_DIRECTORY: &str = "pre-migration";
/// Copies kept there: the one before the latest migration. Older ones are removed.
const PRE_MIGRATION_COPIES: usize = 1;
/// The copy being written, under a name no finished copy has.
const PARTIAL_COPY: &str = "copying.partial";

pub async fn connect(database_url: &str) -> AppResult<SqlitePool> {
    let options = SqliteConnectOptions::from_str(database_url)?
        .create_if_missing(true)
        .foreign_keys(true)
        .pragma("secure_delete", "ON")
        .journal_mode(SqliteJournalMode::Wal)
        .busy_timeout(Duration::from_secs(5));
    let database = options.get_filename().to_path_buf();
    let pool = SqlitePoolOptions::new()
        .max_connections(4)
        .min_connections(1)
        .acquire_timeout(Duration::from_secs(10))
        .connect_with(options)
        .await?;
    require_current_sealing_domain(&pool).await?;
    let migrator = sqlx::migrate!();
    copy_before_migration(&pool, &migrator, &database).await?;
    migrator.run(&pool).await?;
    // No Desktop feed from a previous Server process is still connected.
    sqlx::query("DELETE FROM desktop_notification_presence")
        .execute(&pool)
        .await?;
    Ok(pool)
}

/// Opens a Server's database for a command run beside that Server, such as
/// `stoa-server push-relay`. It creates, migrates and clears nothing, so a running Server keeps its
/// connection state, and it refuses any database this version's Server would not run on as it is:
/// another sealing domain, a migration that failed, one this version does not have or has
/// differently, or one still pending.
pub async fn open_current(database_url: &str) -> AppResult<SqlitePool> {
    // Even when the URL asks for `mode=rwc`.
    let options = SqliteConnectOptions::from_str(database_url)?
        .create_if_missing(false)
        .foreign_keys(true)
        .pragma("secure_delete", "ON")
        .busy_timeout(Duration::from_secs(5));
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await?;
    let not_current = || {
        AppError::configuration(
            "This database is not at this version's schema. Start this version's Server on it first.",
        )
    };
    let domain: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&pool)
        .await?;
    if domain != SEALING_DOMAIN {
        let populated: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM sqlite_schema)")
            .fetch_one(&pool)
            .await?;
        return Err(if domain == 0 && !populated {
            not_current()
        } else {
            other_sealing_domain()
        });
    }
    let applied = if has_migration_ledger(&pool).await? {
        sqlx::query_as::<_, (i64, bool, Vec<u8>)>(
            "SELECT version, success, checksum FROM _sqlx_migrations",
        )
        .fetch_all(&pool)
        .await?
    } else {
        Vec::new()
    };
    let migrator = sqlx::migrate!();
    let known = migrator
        .iter()
        .filter(|migration| migration.migration_type.is_up_migration())
        .map(|migration| (migration.version, &*migration.checksum))
        .collect::<HashMap<_, _>>();
    for (version, success, checksum) in &applied {
        if !success {
            return Err(AppError::configuration(format!(
                "Migration {version} did not finish on this database. Start this version's Server on it to see why."
            )));
        }
        match known.get(version) {
            None => {
                return Err(AppError::configuration(format!(
                    "A newer Server applied migration {version} to this database. Use that version's stoa-server."
                )));
            }
            Some(known) if *known != checksum.as_slice() => {
                return Err(AppError::configuration(format!(
                    "Migration {version} on this database differs from this version's."
                )));
            }
            Some(_) => {}
        }
    }
    if applied.len() != known.len() {
        return Err(not_current());
    }
    Ok(pool)
}

/// The `PRAGMA user_version` a database this Server version seals into carries.
const SEALING_DOMAIN: i64 = 2;

fn other_sealing_domain() -> AppError {
    AppError::configuration(
        "This database uses a different sealing domain. Provision a new database for this Server version.",
    )
}

/// Claim a blank database before any migration writes durable state.
pub(crate) async fn require_current_sealing_domain(pool: &SqlitePool) -> AppResult<()> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let domain: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut *tx)
        .await?;
    if domain == SEALING_DOMAIN {
        tx.commit().await?;
        return Ok(());
    }
    let populated: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM sqlite_schema)")
        .fetch_one(&mut *tx)
        .await?;
    if domain != 0 || populated {
        return Err(other_sealing_domain());
    }
    // SEALING_DOMAIN
    sqlx::query("PRAGMA user_version = 2")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

async fn has_migration_ledger(pool: &SqlitePool) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations')",
    )
    .fetch_one(pool)
    .await
}

fn copy_error(error: std::io::Error) -> crate::error::AppError {
    crate::error::AppError::Configuration(format!("pre-migration copy: {error}"))
}

/// Copies an existing database with pending migrations into `pre-migration/` beside it, so a
/// migration that goes wrong can be undone even where no deployment step took a backup. Startup
/// fails if the copy cannot be made.
async fn copy_before_migration(
    pool: &SqlitePool,
    migrator: &Migrator,
    database: &Path,
) -> AppResult<Option<PathBuf>> {
    let Some(directory) = database
        .parent()
        .filter(|_| database.is_file())
        .map(|parent| parent.join(PRE_MIGRATION_DIRECTORY))
    else {
        return Ok(None);
    };
    if !has_migration_ledger(pool).await? {
        return Ok(None);
    }
    let applied = sqlx::query_scalar::<_, i64>("SELECT version FROM _sqlx_migrations")
        .fetch_all(pool)
        .await?
        .into_iter()
        .collect::<HashSet<_>>();
    let Some(latest) = applied.iter().max().copied() else {
        return Ok(None);
    };
    let Some(next) = migrator
        .iter()
        .filter(|migration| migration.migration_type.is_up_migration())
        .map(|migration| migration.version)
        .filter(|version| !applied.contains(version))
        .min()
    else {
        return Ok(None);
    };
    std::fs::create_dir_all(&directory).map_err(copy_error)?;
    let copy = directory.join(format!(
        "stoa-{latest:04}-to-{next:04}-{}.db",
        crate::hub::unix_time()
    ));
    // A copy has its name only once it is whole: deployment restores the newest one after a
    // version that fails to come up, and a Server stopped while copying leaves only this file.
    let partial = directory.join(PARTIAL_COPY);
    match std::fs::remove_file(&partial) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return Err(copy_error(error));
        }
        _ => {}
    }
    sqlx::query("VACUUM INTO ?")
        .bind(partial.to_string_lossy().into_owned())
        .execute(pool)
        .await?;
    std::fs::rename(&partial, &copy).map_err(copy_error)?;
    tracing::info!(copy = %copy.display(), latest, next, "Copied the database before migrating");
    let mut copies = std::fs::read_dir(&directory)
        .map_err(copy_error)?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("stoa-") && name.ends_with(".db"))
        })
        .collect::<Vec<_>>();
    copies.sort_by_key(|path| {
        std::fs::metadata(path)
            .and_then(|metadata| metadata.modified())
            .ok()
    });
    let excess = copies.len().saturating_sub(PRE_MIGRATION_COPIES);
    for old in copies.into_iter().take(excess) {
        if let Err(error) = std::fs::remove_file(&old) {
            tracing::warn!(%error, copy = %old.display(), "Could not remove an old pre-migration copy");
        }
    }
    Ok(Some(copy))
}

#[cfg(test)]
pub async fn test_pool() -> SqlitePool {
    let options = SqliteConnectOptions::from_str("sqlite::memory:")
        .unwrap()
        .foreign_keys(true);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .unwrap();
    sqlx::migrate!().run(&pool).await.unwrap();
    pool
}

#[cfg(test)]
mod tests {
    use sqlx::AssertSqlSafe;

    use super::*;

    #[tokio::test]
    async fn sealing_domain_claims_only_a_blank_database() {
        let open = || {
            SqlitePoolOptions::new()
                .max_connections(1)
                .connect("sqlite::memory:")
        };
        let pool = open().await.unwrap();
        sqlx::migrate!().run(&pool).await.unwrap();
        assert!(require_current_sealing_domain(&pool).await.is_err());
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(version, 0);

        let current = open().await.unwrap();
        require_current_sealing_domain(&current).await.unwrap();
        sqlx::migrate!().run(&current).await.unwrap();
        require_current_sealing_domain(&current).await.unwrap();
    }

    /// An operator command beside a running Server opens its database without creating, migrating
    /// or clearing anything, such as the Desktop presence the Server clears only as it starts.
    #[tokio::test]
    async fn a_command_beside_the_server_leaves_its_database_as_it_is() {
        let root = std::env::temp_dir().join(format!("stoa-open-current-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("stoa.db");
        let url = format!("sqlite://{}", database.display());
        assert!(open_current(&url).await.is_err());
        assert!(open_current(&format!("{url}?mode=rwc")).await.is_err());
        assert!(!database.exists(), "a missing database is not created");

        let server = connect(&url).await.unwrap();
        sqlx::query(
            "INSERT INTO access_bundles(id) VALUES ('b');
             INSERT INTO access_devices(id, bundle_id, name, kind, token_hash, encryption_key)
                 VALUES ('d', 'b', 'Desktop', 'device', 'h', 'k');
             INSERT INTO desktop_notification_presence(device_id, feed_id) VALUES ('d', 'f');",
        )
        .execute(&server)
        .await
        .unwrap();
        let command = open_current(&url).await.unwrap();
        crate::push_relay::clients(&command).await.unwrap();
        command.close().await;
        let present: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM desktop_notification_presence")
            .fetch_one(&server)
            .await
            .unwrap();
        assert_eq!(present, 1);
        server.close().await;
        std::fs::remove_dir_all(&root).ok();
    }

    /// An operator command refuses a database its Server would not run on as it is.
    #[tokio::test]
    async fn a_command_beside_the_server_refuses_a_database_not_at_its_schema() {
        let root = std::env::temp_dir().join(format!("stoa-open-current-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let url = format!("sqlite://{}", root.join("stoa.db").display());
        let server = connect(&url).await.unwrap();
        // Keep one copy of the original row on the connection that mutates the ledger.
        // The operator command still opens the database independently.
        let mut fixture = server.acquire().await.unwrap();
        sqlx::query("CREATE TEMP TABLE saved_migration AS SELECT * FROM _sqlx_migrations ORDER BY version DESC LIMIT 1")
            .execute(&mut *fixture)
            .await
            .unwrap();
        let latest: i64 = sqlx::query_scalar("SELECT version FROM saved_migration")
            .fetch_one(&mut *fixture)
            .await
            .unwrap();
        let restore_latest =
            "INSERT OR REPLACE INTO _sqlx_migrations SELECT * FROM saved_migration";
        let mut refused = async |change: &str, undo: &str, reason: &str| {
            sqlx::raw_sql(AssertSqlSafe(change.to_owned()))
                .execute(&mut *fixture)
                .await
                .unwrap();
            let Err(error) = open_current(&url).await else {
                panic!("a database after `{change}` was opened");
            };
            assert!(error.to_string().contains(reason), "{change}: {error}");
            sqlx::raw_sql(AssertSqlSafe(undo.to_owned()))
                .execute(&mut *fixture)
                .await
                .unwrap();
        };
        refused(
            "PRAGMA user_version = 3",
            "PRAGMA user_version = 2",
            "sealing domain",
        )
        .await;
        refused(
            &format!("UPDATE _sqlx_migrations SET success = 0 WHERE version = {latest}"),
            restore_latest,
            "did not finish",
        )
        .await;
        refused(
            &format!(
                "INSERT INTO _sqlx_migrations(version, description, success, checksum, execution_time)
                 VALUES ({}, 'next', 1, x'00', 0)",
                latest + 1
            ),
            &format!("DELETE FROM _sqlx_migrations WHERE version = {}", latest + 1),
            "newer Server",
        )
        .await;
        refused(
            &format!("UPDATE _sqlx_migrations SET checksum = x'00' WHERE version = {latest}"),
            restore_latest,
            "differs",
        )
        .await;
        refused(
            &format!("DELETE FROM _sqlx_migrations WHERE version = {latest}"),
            restore_latest,
            "Start this version's Server",
        )
        .await;
        drop(fixture);
        open_current(&url).await.unwrap().close().await;
        server.close().await;
        std::fs::remove_dir_all(&root).ok();
    }

    /// A database with rows and pending migrations is copied first; a current one is not.
    #[tokio::test]
    async fn migrating_a_database_copies_it_first() {
        use sqlx::{
            SqlSafeStr,
            migrate::{Migration, MigrationType},
        };

        let root =
            std::env::temp_dir().join(format!("stoa-pre-migration-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&root).unwrap();
        let database = root.join("stoa.db");
        let url = format!("sqlite://{}", database.display());
        {
            let options = SqliteConnectOptions::from_str(&url)
                .unwrap()
                .create_if_missing(true)
                .foreign_keys(true);
            let pool = SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(options)
                .await
                .unwrap();
            sqlx::migrate!().run(&pool).await.unwrap();
            sqlx::query("INSERT INTO daemons (id) VALUES ('d')")
                .execute(&pool)
                .await
                .unwrap();
            pool.close().await;
        }
        let copies = || {
            std::fs::read_dir(root.join(PRE_MIGRATION_DIRECTORY))
                .map(|entries| {
                    entries
                        .filter_map(Result::ok)
                        .map(|entry| entry.path())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        };
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect(&url)
            .await
            .unwrap();
        // A later release's migration, pending on this database.
        let mut migrations = sqlx::migrate!().iter().cloned().collect::<Vec<_>>();
        let current = migrations
            .iter()
            .map(|migration| migration.version)
            .max()
            .unwrap();
        migrations.push(Migration::new(
            current + 1,
            "next".into(),
            MigrationType::Simple,
            AssertSqlSafe("ALTER TABLE daemons ADD COLUMN next TEXT").into_sql_str(),
            false,
        ));
        let next = Migrator::with_migrations(migrations);
        copy_before_migration(&pool, &next, &database)
            .await
            .unwrap();
        next.run(&pool).await.unwrap();
        let made = copies();
        assert_eq!(made.len(), 1);
        assert!(
            made[0]
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with(&format!("stoa-{current:04}-to-{:04}-", current + 1))
        );
        let copy = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::from_str(&format!("sqlite://{}", made[0].display())).unwrap(),
            )
            .await
            .unwrap();
        let rows: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM daemons")
            .fetch_one(&copy)
            .await
            .unwrap();
        assert_eq!(rows, 1);
        copy.close().await;
        copy_before_migration(&pool, &next, &database)
            .await
            .unwrap();
        pool.close().await;
        assert_eq!(copies().len(), 1);
        std::fs::remove_dir_all(&root).ok();
    }
}
