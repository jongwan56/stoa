//! The Daemon's durable Host keys and the local enrollment rules.

use std::{collections::BTreeMap, io::ErrorKind};

use p256::{
    PublicKey,
    ecdsa::SigningKey,
    elliptic_curve::{Generate, sec1::ToSec1Point},
    pkcs8::{DecodePublicKey, EncodePublicKey},
};
use serde::Deserialize;
use sqlx::SqlitePool;
use stoa_protocol::{
    EnvelopeSource, HostDelivery, HostIdentityKey, HostKeyState, HostKeyView, KeyGenerationState,
    KeyGenerationStatement, KeyRecipients, PairAccept, PairGeneration, PrepareKeyGeneration,
    PublishRecipientEnvelope, RecipientEnvelope,
};

use super::*;
use crate::{
    api::ServerApi,
    config::Paths,
    error::{DaemonError, DaemonResult},
    files::{atomic_write, read_secret},
};

pub(crate) const HOST_KEYS_FILE: &str = "host-keys.json";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyFile {
    identity: Key,
    #[serde(default)]
    sent_prepare: Option<KeyGenerationStatement>,
    generations: BTreeMap<u32, Key>,
    // Last authenticated generation selection, to restore local routes while offline.
    relay_statement: Option<KeyGenerationStatement>,
}

pub(crate) enum DeliveryOutcome {
    Accepted,
    Rejected,
    Deferred,
}

pub(crate) enum PairOutcome {
    AwaitingKey,
    Rejected,
    Accepted(PairAccept),
}

pub(crate) struct HostKeys {
    file: KeyFile,
    path: std::path::PathBuf,
    view: HostKeyView,
    identity_key: String,
    identity_point: [u8; 65],
    daemon: DaemonId,
}

impl KeyFile {
    fn checked_key(&self, daemon: DaemonId, statement: &KeyGenerationStatement) -> Option<&Key> {
        let key = self.generations.get(&statement.g).filter(|key| {
            URL_SAFE_NO_PAD.encode(commitment(key, daemon, statement.g)) == statement.commitment
        });
        if key.is_none() {
            tracing::warn!(
                code = "sealed_record_key_missing",
                generation = statement.g,
                "Host key unavailable or commitment mismatch"
            );
        }
        key
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InviteKey {
    invite_id: Uuid,
    confirm_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShareKeyDelivery {
    key_share_id: Uuid,
    key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NotificationKeyDelivery {
    device_id: Uuid,
    installation_id: Uuid,
    notification_key: String,
    /// The language the installation's app reads.
    language: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Introduction {
    device_id: Uuid,
    encryption_key: String,
}

pub(crate) struct KeyHost<'a> {
    pub api: &'a ServerApi,
    pub daemon: DaemonId,
    pub credential: &'a str,
    pub database: &'a SqlitePool,
}

impl KeyHost<'_> {
    async fn state(&self) -> DaemonResult<HostKeyState> {
        self.api.get_key_state(self.daemon, self.credential).await
    }

    async fn post(&self, suffix: &str, body: &impl Serialize) -> DaemonResult<()> {
        self.api
            .post_key_request(self.daemon, self.credential, suffix, body)
            .await
    }
}

/// Replacements resealed from one page, sent together once they would pass
/// [`Self::MAX_LEN`] values or [`Self::MAX_BYTES`] of sealed text. A larger value goes alone.
#[derive(Default)]
struct ReplacementBatch {
    updates: Vec<stoa_protocol::HostSealedUpdate>,
    bytes: usize,
}

impl ReplacementBatch {
    const MAX_LEN: usize = 256;
    const MAX_BYTES: usize = 1024 * 1024;

    async fn push(
        &mut self,
        host: &KeyHost<'_>,
        update: stoa_protocol::HostSealedUpdate,
    ) -> DaemonResult<()> {
        let bytes = update.previous.as_str().len() + update.sealed.as_str().len();
        if self.updates.len() == Self::MAX_LEN || self.bytes + bytes > Self::MAX_BYTES {
            self.send(host).await?;
        }
        self.bytes += bytes;
        self.updates.push(update);
        Ok(())
    }

    async fn send(&mut self, host: &KeyHost<'_>) -> DaemonResult<()> {
        if !self.updates.is_empty() {
            host.post("sealed", &self.updates).await?;
            self.updates.clear();
            self.bytes = 0;
        }
        Ok(())
    }
}

fn crypto(error: CryptoError) -> DaemonError {
    DaemonError::configuration(error.to_string())
}

fn invalid(message: &str) -> DaemonError {
    DaemonError::configuration(message)
}

fn decode<const LEN: usize>(encoded: &str) -> DaemonResult<[u8; LEN]> {
    URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| invalid("invalid E2E field encoding"))?
        .try_into()
        .map_err(|_| invalid("invalid E2E field length"))
}

fn point(spki: &str) -> DaemonResult<[u8; 65]> {
    let spki = URL_SAFE_NO_PAD
        .decode(spki)
        .map_err(|_| invalid("invalid E2E public key encoding"))?;
    let public =
        PublicKey::from_public_key_der(&spki).map_err(|_| invalid("invalid E2E public key"))?;
    public
        .to_sec1_point(false)
        .as_bytes()
        .try_into()
        .map_err(|_| invalid("invalid E2E public key length"))
}

fn signing_key(file: &KeyFile) -> DaemonResult<SigningKey> {
    SigningKey::from_slice(&file.identity).map_err(|_| invalid("invalid stored Host identity"))
}

const RESET_FILE: &str = "key-reset.json";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetIntent {
    reset_id: Uuid,
    identity: Key,
    root: Key,
}

impl ResetIntent {
    fn request(&self) -> DaemonResult<stoa_protocol::KeyResetRequest> {
        let identity = SigningKey::from_slice(&self.identity)
            .map_err(|_| invalid("invalid reset identity"))?;
        let public = identity
            .verifying_key()
            .to_public_key_der()
            .map_err(|_| invalid("could not encode reset identity"))?;
        Ok(stoa_protocol::KeyResetRequest {
            reset_id: self.reset_id,
            identity_key: URL_SAFE_NO_PAD.encode(public.as_bytes()),
        })
    }

    fn load(paths: &Paths) -> DaemonResult<Option<Self>> {
        match read_secret(&paths.config_dir.join(RESET_FILE)) {
            Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
            Err(error)
                if error
                    .io()
                    .is_some_and(|io| io.kind() == ErrorKind::NotFound) =>
            {
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }
}

pub(crate) fn reset_pending(paths: &Paths) -> bool {
    paths.config_dir.join(RESET_FILE).exists()
}

async fn reset_lock(paths: &Paths) -> DaemonResult<std::fs::File> {
    let path = paths.config_dir.join("key-reset.lock");
    stoa_text::spawn_blocking(move || {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(path)?;
        fs2::FileExt::lock_exclusive(&file)?;
        Ok::<_, std::io::Error>(file)
    })
    .await
    .map_err(|error| DaemonError::configuration(error.to_string()))?
    .map_err(Into::into)
}

pub(crate) async fn begin_reset(
    api: &ServerApi,
    daemon: DaemonId,
    credential: &str,
    paths: &Paths,
) -> DaemonResult<stoa_protocol::KeyResetView> {
    let lock = reset_lock(paths).await?;
    let intent = if let Some(intent) = ResetIntent::load(paths)? {
        intent
    } else {
        let intent = ResetIntent {
            reset_id: Uuid::now_v7(),
            identity: SigningKey::generate_from_rng(&mut rand::rng())
                .to_bytes()
                .into(),
            root: rand::random(),
        };
        atomic_write(
            &paths.config_dir.join(RESET_FILE),
            &serde_json::to_vec(&intent)?,
            true,
        )?;
        intent
    };
    drop(lock);
    api.start_key_reset(daemon, credential, &intent.request()?)
        .await
}

pub async fn request_reset_from_cli(paths: &Paths) -> DaemonResult<()> {
    let config = crate::config::DaemonConfig::load(&paths.config_file)?;
    let credential = crate::config::read_credential(&paths.credential_file)?;
    let api = ServerApi::new(config.server_url)?;
    let result = begin_reset(&api, config.daemon_id, &credential, paths).await?;
    println!(
        "Key reset {} is {:?}. Approve the request from a remembered Stoa device.",
        result.reset_id, result.state
    );
    Ok(())
}

/// The draft remains authoritative until the Server returns a terminal result.
pub(crate) async fn recover_reset(host: &KeyHost<'_>, paths: &Paths) -> DaemonResult<bool> {
    use stoa_protocol::KeyResetState;
    let Some(intent) = ResetIntent::load(paths)? else {
        return Ok(false);
    };
    let status = match host
        .api
        .key_reset_status(host.daemon, host.credential, intent.reset_id)
        .await?
    {
        Some(status) => status,
        None => {
            host.api
                .start_key_reset(host.daemon, host.credential, &intent.request()?)
                .await?
        }
    };
    let _lock = reset_lock(paths).await?;
    if ResetIntent::load(paths)?.is_none_or(|current| current.reset_id != intent.reset_id) {
        return Ok(reset_pending(paths));
    }
    match status.state {
        KeyResetState::Pending => return Ok(true),
        KeyResetState::Completed => {
            let file = KeyFile {
                identity: intent.identity,
                sent_prepare: None,
                generations: BTreeMap::from([(status.next_generation, intent.root)]),
                relay_statement: None,
            };
            atomic_write(
                &paths.config_dir.join(HOST_KEYS_FILE),
                &serde_json::to_vec(&file)?,
                true,
            )?;
            let mut tx = host.database.begin().await?;
            sqlx::query("DELETE FROM e2e_devices")
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM e2e_invite_keys")
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
        }
        KeyResetState::Expired | KeyResetState::Denied | KeyResetState::Superseded => {}
    }
    std::fs::remove_file(paths.config_dir.join(RESET_FILE))?;
    Ok(false)
}

impl HostKeys {
    /// Keys with no generation the Server lists, standing in for a Host that holds its keys.
    #[cfg(all(test, unix))]
    pub(crate) fn fixture(daemon: DaemonId) -> Self {
        Self {
            file: KeyFile {
                identity: [0; 32],
                sent_prepare: None,
                generations: BTreeMap::new(),
                relay_statement: None,
            },
            path: "unused-fixture".into(),
            view: HostKeyView {
                identity_key: None,
                rotation_pending: false,
                generation_floor: 0,
                keys_missing: false,
                generations: Vec::new(),
            },
            identity_key: String::new(),
            identity_point: [0; 65],
            daemon,
        }
    }

    /// Keys during a reseal: generation 1 retiring and 2 active, both held, as the Server lists them
    /// in the returned view.
    #[cfg(all(test, unix))]
    pub(crate) fn rotating_fixture(daemon: DaemonId) -> (Self, HostKeyView) {
        let row = |g, key, state| stoa_protocol::HostKeyGeneration {
            statement: KeyGenerationStatement {
                g,
                removal_revision: 0,
                previous_active: 0,
                commitment: URL_SAFE_NO_PAD.encode(commitment(key, daemon, g)),
                signature: String::new(),
            },
            state,
            envelope: None,
            envelope_source: None,
        };
        let (retiring, active) = ([7; 32], [8; 32]);
        let mut keys = Self::fixture(daemon);
        keys.view.generations = vec![
            row(1, &retiring, KeyGenerationState::Retiring),
            row(2, &active, KeyGenerationState::Active),
        ];
        keys.file.generations = BTreeMap::from([(1, retiring), (2, active)]);
        keys.file.relay_statement = Some(keys.view.generations[1].statement.clone());
        let view = keys.view.clone();
        (keys, view)
    }

    pub(crate) async fn establish(host: &KeyHost<'_>, paths: &Paths) -> DaemonResult<Option<Self>> {
        let state = host.state().await?;
        let path = paths.config_dir.join(HOST_KEYS_FILE);
        let file: KeyFile = match read_secret(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error)
                if error
                    .io()
                    .is_some_and(|source| source.kind() == ErrorKind::NotFound) =>
            {
                if state.view.identity_key.is_some() || !state.view.generations.is_empty() {
                    return Ok(None);
                }
                let file = KeyFile {
                    identity: SigningKey::generate_from_rng(&mut rand::rng())
                        .to_bytes()
                        .into(),
                    sent_prepare: None,
                    generations: BTreeMap::from([(1, rand::random())]),
                    relay_statement: None,
                };
                atomic_write(&path, &serde_json::to_vec(&file)?, true)?;
                file
            }
            Err(error) => return Err(error),
        };
        let secret = signing_key(&file)?;
        let identity_der = secret
            .verifying_key()
            .to_public_key_der()
            .map_err(|_| invalid("could not encode Host identity public key"))?;
        let identity_key = URL_SAFE_NO_PAD.encode(identity_der.as_bytes());
        let identity_point = point(&identity_key)?;
        if let Some(server_key) = &state.view.identity_key {
            if server_key != &identity_key {
                return Err(invalid("local Host key file has a different identity"));
            }
        } else {
            host.post(
                "identity",
                &HostIdentityKey {
                    identity_key: identity_key.clone(),
                },
            )
            .await?;
        }
        let mut keys = Self {
            file,
            path,
            view: state.view,
            identity_key,
            identity_point,
            daemon: host.daemon,
        };
        keys.reconcile_membership(host, &state.recipients).await?;
        Ok(Some(keys))
    }

    pub(crate) async fn reconcile_membership(
        &mut self,
        host: &KeyHost<'_>,
        recipients: &KeyRecipients,
    ) -> DaemonResult<()> {
        if let Some(statement) = &self.file.sent_prepare {
            host.post("key-generations/abandon", statement).await?;
            self.file.generations.remove(&statement.g);
            self.file.sent_prepare = None;
            atomic_write(&self.path, &serde_json::to_vec(&self.file)?, true)?;
        }
        self.remove_devices(host, recipients).await?;
        self.refresh_view(host).await?;
        let active = self
            .view
            .generations
            .iter()
            .find(|row| row.state == KeyGenerationState::Active)
            .map_or(0, |row| row.statement.g);
        if active == 0 || self.view.rotation_pending {
            for outdated in self.view.generations.iter().filter(|row| {
                row.state == KeyGenerationState::Prepared
                    && row.statement.removal_revision != recipients.removal_revision
            }) {
                match host
                    .post(
                        &format!("key-generations/{}/activate", outdated.statement.g),
                        &(),
                    )
                    .await
                {
                    Err(DaemonError::Request(error))
                        if error.status() == Some(reqwest::StatusCode::CONFLICT) => {}
                    other => other?,
                }
            }
            self.refresh_view(host).await?;
            let prepared = self
                .view
                .generations
                .iter()
                .find(|row| {
                    row.state == KeyGenerationState::Prepared
                        && row.statement.removal_revision == recipients.removal_revision
                        && row.statement.previous_active == active
                })
                .map(|row| &row.statement);
            let generation = if let Some(statement) = prepared {
                self.local_key(statement)
                    .ok_or_else(|| invalid("sealed_record_key_missing"))?;
                statement.g
            } else {
                let generation = self
                    .view
                    .generations
                    .iter()
                    .map(|row| row.statement.g)
                    .max()
                    .unwrap_or(0)
                    .max(self.view.generation_floor)
                    .checked_add(1)
                    .ok_or_else(|| invalid("Host key generation exhausted"))?;
                let key = *self
                    .file
                    .generations
                    .entry(generation)
                    .or_insert_with(rand::random);
                atomic_write(&self.path, &serde_json::to_vec(&self.file)?, true)?;
                let statement =
                    self.statement(&key, generation, recipients.removal_revision, active)?;
                let envelopes = self
                    .prepared_envelopes(host, &statement, recipients)
                    .await?;
                self.file.sent_prepare = Some(statement.clone());
                atomic_write(&self.path, &serde_json::to_vec(&self.file)?, true)?;
                host.post(
                    "key-generations",
                    &PrepareKeyGeneration {
                        statement,
                        envelopes,
                    },
                )
                .await?;
                self.file.sent_prepare = None;
                atomic_write(&self.path, &serde_json::to_vec(&self.file)?, true)?;
                generation
            };
            host.post(&format!("key-generations/{generation}/activate"), &())
                .await?;
            self.refresh_view(host).await?;
        }
        self.remove_unused_keys()?;
        self.sync_recipients(host, recipients).await
    }

    pub(crate) async fn ensure_profile(&self, host: &KeyHost<'_>) -> DaemonResult<()> {
        let Some((generation, key)) = self.relay_key().active else {
            return Ok(());
        };
        let hostname = crate::api::hostname();
        let mut name = String::new();
        for character in hostname.trim().chars().filter(|value| !value.is_control()) {
            if name.len() + character.len_utf8() > 512 {
                break;
            }
            name.push(character);
        }
        if name.is_empty() {
            return Err(invalid("Host hostname is empty"));
        }
        let profile = seal_value(
            &key,
            host.daemon,
            generation,
            "host.profile",
            &stoa_protocol::HostProfile { name },
        )
        .map_err(crypto)?;
        host.post("profile/initialize", &profile).await
    }

    pub(crate) async fn rotate_stored_values(&mut self, host: &KeyHost<'_>) -> DaemonResult<()> {
        let Some((active, root)) = self.relay_key().active else {
            return Ok(());
        };
        for generation in self
            .view
            .generations
            .iter()
            .filter(|row| row.state == KeyGenerationState::Retiring)
        {
            let Some(key) = self.local_key(&generation.statement) else {
                continue;
            };
            let generation = generation.statement.g;
            loop {
                let page = host
                    .api
                    .get_sealed_records(host.daemon, host.credential, generation)
                    .await?;
                if page.is_empty() {
                    break;
                }
                let mut batch = ReplacementBatch::default();
                for record in page {
                    let (_, purpose, _) = record.sealed.parts();
                    let plain = match open_value_bytes(
                        key,
                        host.daemon,
                        generation,
                        purpose,
                        &record.sealed,
                    ) {
                        Ok(plain) => plain,
                        Err(CryptoError::Authentication) => {
                            tracing::warn!(
                                code = "sealed_record_invalid",
                                "Discarding unauthenticated Host record"
                            );
                            host.post("sealed/discard", &record).await?;
                            continue;
                        }
                        Err(error) => return Err(crypto(error)),
                    };
                    let replacement = seal_value_bytes(
                        &root,
                        &rand::random(),
                        host.daemon,
                        active,
                        purpose,
                        &plain,
                    )
                    .map_err(crypto)?;
                    let tag = super::stored_pane::reseal_tag(
                        &root,
                        host.daemon,
                        active,
                        record.tag_basis,
                        &plain,
                    )
                    .map_err(crypto)?;
                    batch
                        .push(
                            host,
                            stoa_protocol::HostSealedUpdate {
                                address: record.address,
                                previous: record.sealed,
                                sealed: replacement,
                                tag,
                            },
                        )
                        .await?;
                }
                batch.send(host).await?;
            }
            host.post(&format!("key-generations/{generation}/retire"), &())
                .await?;
        }
        self.refresh_view(host).await?;
        self.remove_unused_keys()
    }

    fn local_key(&self, statement: &KeyGenerationStatement) -> Option<&Key> {
        self.file.checked_key(self.daemon, statement)
    }

    pub(crate) fn needs_rotation(&self, revision: u64) -> bool {
        self.view.rotation_pending
            || self.view.generations.iter().any(|row| {
                row.state == KeyGenerationState::Active && row.statement.removal_revision < revision
            })
    }

    async fn remove_devices(
        &self,
        host: &KeyHost<'_>,
        recipients: &KeyRecipients,
    ) -> DaemonResult<()> {
        let allowed = serde_json::to_string(
            &recipients
                .devices
                .iter()
                .map(|d| d.device_id)
                .collect::<Vec<_>>(),
        )?;
        let removed = serde_json::to_string(
            &recipients
                .removals
                .iter()
                .flat_map(|r| &r.device_ids)
                .collect::<Vec<_>>(),
        )?;
        let mut tx = host.database.begin().await?;
        sqlx::query(
            "DELETE FROM e2e_devices WHERE device_id IN (SELECT value FROM json_each(?))
               OR device_id NOT IN (SELECT value FROM json_each(?))",
        )
        .bind(&removed)
        .bind(&allowed)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "DELETE FROM e2e_notification_keys WHERE device_id IN (SELECT value FROM json_each(?))
               OR device_id NOT IN (SELECT value FROM json_each(?))",
        )
        .bind(&removed)
        .bind(&allowed)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        if let Some(revision) = recipients.removals.iter().map(|r| r.removal_revision).max() {
            host.post(
                "removals/ack",
                &stoa_protocol::HostRemovalAck {
                    removal_revision: revision,
                },
            )
            .await?;
        }
        Ok(())
    }

    async fn prepared_envelopes(
        &self,
        host: &KeyHost<'_>,
        statement: &KeyGenerationStatement,
        recipients: &KeyRecipients,
    ) -> DaemonResult<Vec<RecipientEnvelope>> {
        let registered: Vec<(String, String, String)> =
            sqlx::query_as("SELECT device_id, encryption_key, source FROM e2e_devices")
                .fetch_all(host.database)
                .await?;
        let mut result = Vec::new();
        for (id, key, source) in registered {
            let id = Uuid::parse_str(&id).map_err(|_| invalid("invalid enrolled device ID"))?;
            if recipients.devices.iter().any(|device| {
                device.device_id == id && device.encryption_key.as_deref() == Some(&key)
            }) {
                result.push(self.envelope(
                    statement,
                    id,
                    &key,
                    EnvelopeSource::try_from(source.as_str()).map_err(invalid)?,
                )?);
            }
        }
        Ok(result)
    }

    fn remove_unused_keys(&mut self) -> DaemonResult<()> {
        let before = self.file.generations.len();
        for generation in &self.view.generations {
            if matches!(
                generation.state,
                KeyGenerationState::Abandoned | KeyGenerationState::Retired
            ) {
                self.file.generations.remove(&generation.statement.g);
            }
        }
        if self.file.generations.len() != before {
            atomic_write(&self.path, &serde_json::to_vec(&self.file)?, true)?;
        }
        Ok(())
    }

    pub(crate) async fn refresh_view(&mut self, host: &KeyHost<'_>) -> DaemonResult<()> {
        self.view = host.state().await?.view;
        let statement = self
            .active_statement()
            .filter(|statement| !self.view.rotation_pending && self.local_key(statement).is_some())
            .cloned();
        if self.file.relay_statement != statement {
            self.file.relay_statement = statement;
            atomic_write(&self.path, &serde_json::to_vec(&self.file)?, true)?;
        }
        Ok(())
    }

    pub(crate) fn cached_relay_key(
        paths: &Paths,
        daemon: DaemonId,
    ) -> DaemonResult<crate::terminal::TerminalRelayKey> {
        if reset_pending(paths) {
            return Ok(crate::terminal::TerminalRelayKey {
                active: None,
                rotating: true,
            });
        }
        let bytes = match read_secret(&paths.config_dir.join(HOST_KEYS_FILE)) {
            Ok(bytes) => bytes,
            Err(error)
                if error
                    .io()
                    .is_some_and(|io| io.kind() == ErrorKind::NotFound) =>
            {
                return Ok(Default::default());
            }
            Err(error) => return Err(error),
        };
        let file: KeyFile = serde_json::from_slice(&bytes)?;
        Ok(crate::terminal::TerminalRelayKey {
            active: file.relay_statement.as_ref().and_then(|statement| {
                file.checked_key(daemon, statement)
                    .map(|key| (statement.g, *key))
            }),
            rotating: false,
        })
    }

    fn active_statement(&self) -> Option<&KeyGenerationStatement> {
        self.view
            .generations
            .iter()
            .find(|generation| generation.state == KeyGenerationState::Active)
            .map(|generation| &generation.statement)
    }

    pub(crate) fn readable_keys(&self) -> BTreeMap<u32, Key> {
        self.view
            .generations
            .iter()
            .filter(|row| {
                matches!(
                    row.state,
                    KeyGenerationState::Active | KeyGenerationState::Retiring
                )
            })
            .filter_map(|row| {
                self.local_key(&row.statement)
                    .map(|key| (row.statement.g, *key))
            })
            .collect()
    }

    pub(crate) fn relay_key(&self) -> crate::terminal::TerminalRelayKey {
        crate::terminal::TerminalRelayKey {
            rotating: self.view.rotation_pending,
            active: self
                .active_statement()
                .and_then(|statement| self.local_key(statement).map(|key| (statement.g, *key))),
        }
    }

    fn statement(
        &self,
        key: &Key,
        g: u32,
        revision: u64,
        previous: u32,
    ) -> DaemonResult<KeyGenerationStatement> {
        let commitment = commitment(key, self.daemon, g);
        let statement = generation_statement(self.daemon, g, revision, previous, &commitment);
        let signature = sign_generation(&signing_key(&self.file)?, &statement);
        Ok(KeyGenerationStatement {
            g,
            removal_revision: revision,
            previous_active: previous,
            commitment: URL_SAFE_NO_PAD.encode(commitment),
            signature: URL_SAFE_NO_PAD.encode(signature),
        })
    }

    fn live_generations(&self) -> impl Iterator<Item = &KeyGenerationStatement> {
        self.view
            .generations
            .iter()
            .filter(|row| {
                matches!(
                    row.state,
                    KeyGenerationState::Active | KeyGenerationState::Retiring
                )
            })
            .map(|row| &row.statement)
            .filter(|statement| self.local_key(statement).is_some())
    }

    fn envelope(
        &self,
        statement: &KeyGenerationStatement,
        device_id: Uuid,
        encryption_key: &str,
        source: EnvelopeSource,
    ) -> DaemonResult<RecipientEnvelope> {
        let g = statement.g;
        let recipient = point(encryption_key)?;
        let envelope = seal_envelope(
            &recipient,
            &envelope_info(self.daemon, g, device_id),
            self.local_key(statement)
                .ok_or_else(|| invalid("sealed_record_key_missing"))?,
        )
        .map_err(crypto)?;
        Ok(RecipientEnvelope {
            device_id,
            encryption_key: encryption_key.to_owned(),
            envelope: URL_SAFE_NO_PAD.encode(envelope),
            source,
        })
    }

    async fn supply_envelopes(
        &self,
        host: &KeyHost<'_>,
        device_id: Uuid,
        encryption_key: &str,
        removal_revision: u64,
    ) -> DaemonResult<()> {
        let source: String =
            sqlx::query_scalar("SELECT source FROM e2e_devices WHERE device_id = ?")
                .bind(device_id.to_string())
                .fetch_one(host.database)
                .await?;
        let source = EnvelopeSource::try_from(source.as_str()).map_err(invalid)?;
        for statement in self.live_generations() {
            let g = statement.g;
            let envelope = self.envelope(statement, device_id, encryption_key, source)?;
            host.post(
                &format!("key-generations/{g}/envelopes"),
                &PublishRecipientEnvelope {
                    removal_revision,
                    envelope,
                },
            )
            .await?;
        }
        Ok(())
    }

    pub(crate) async fn sync_recipients(
        &self,
        host: &KeyHost<'_>,
        recipients: &KeyRecipients,
    ) -> DaemonResult<()> {
        for device in &recipients.devices {
            let enrolled: Option<String> =
                sqlx::query_scalar("SELECT encryption_key FROM e2e_devices WHERE device_id = ?")
                    .bind(device.device_id.to_string())
                    .fetch_optional(host.database)
                    .await?;
            if let Some(enrolled) = enrolled {
                self.supply_envelopes(
                    host,
                    device.device_id,
                    &enrolled,
                    recipients.removal_revision,
                )
                .await?;
            }
        }
        Ok(())
    }

    pub(crate) async fn accept(
        &self,
        host: &KeyHost<'_>,
        pending: &stoa_protocol::PendingPairHello,
    ) -> DaemonResult<PairOutcome> {
        let hello = &pending.hello;
        let confirm_key: Option<Vec<u8>> = sqlx::query_scalar(
            "SELECT confirm_key FROM e2e_invite_keys
             WHERE invite_id = ? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
        )
        .bind(hello.invite_id.to_string())
        .fetch_optional(host.database)
        .await?;
        let Some(confirm_key) = confirm_key else {
            return Ok(PairOutcome::AwaitingKey);
        };
        let key: Key = confirm_key
            .try_into()
            .map_err(|_| invalid("invalid stored confirmation key"))?;
        let state = host.state().await?;
        if state.view.rotation_pending
            || pending.removal_revision != state.recipients.removal_revision
        {
            return Ok(PairOutcome::AwaitingKey);
        }
        let recipients = state.recipients;
        if !recipient_key_matches(&recipients, hello.device_id, &hello.encryption_key) {
            return Ok(PairOutcome::Rejected);
        }
        let (Ok(device_point), Ok(device_nonce), Ok(device_mac)) = (
            point(&hello.encryption_key),
            decode(&hello.nonce_d),
            decode(&hello.mac_d),
        ) else {
            return Ok(PairOutcome::Rejected);
        };
        let transcript = PairTranscript {
            invite_id: hello.invite_id,
            daemon_id: host.daemon,
            device_id: hello.device_id,
            device_point: &device_point,
            device_nonce: &device_nonce,
        };
        if transcript.verify_device(&key, &device_mac).is_err() {
            return Ok(PairOutcome::Rejected);
        }
        if self.relay_key().active.is_none() {
            return Ok(PairOutcome::AwaitingKey);
        }
        let mut proof_envelopes = Vec::new();
        let mut generations = Vec::new();
        for statement in self.live_generations() {
            let envelope = seal_envelope(
                &device_point,
                &envelope_info(host.daemon, statement.g, hello.device_id),
                self.local_key(statement)
                    .ok_or_else(|| invalid("sealed_record_key_missing"))?,
            )
            .map_err(crypto)?;
            generations.push(PairGeneration {
                statement: statement.clone(),
                envelope: URL_SAFE_NO_PAD.encode(&envelope),
            });
            proof_envelopes.push((statement.g, envelope));
        }
        let envelopes = proof_envelopes
            .iter()
            .map(|(g, envelope)| (*g, envelope.as_slice()))
            .collect::<Vec<_>>();
        let host_nonce: Salt = rand::random();
        let mac = transcript.mac_host(&key, &host_nonce, &self.identity_point, &envelopes);
        if !register_device(
            host.database,
            hello.device_id,
            &hello.encryption_key,
            "pair",
        )
        .await?
        {
            return Ok(PairOutcome::Rejected);
        }
        self.supply_envelopes(
            host,
            hello.device_id,
            &hello.encryption_key,
            recipients.removal_revision,
        )
        .await?;
        Ok(PairOutcome::Accepted(PairAccept {
            invite_id: hello.invite_id,
            device_id: hello.device_id,
            removal_revision: recipients.removal_revision,
            nonce_h: URL_SAFE_NO_PAD.encode(host_nonce),
            identity_key: self.identity_key.clone(),
            generations,
            mac_h: URL_SAFE_NO_PAD.encode(mac),
        }))
    }

    pub(crate) async fn delivery(
        &self,
        host: &KeyHost<'_>,
        delivery: &HostDelivery,
    ) -> DaemonResult<DeliveryOutcome> {
        let (generation, purpose, _) = delivery.sealed.parts();
        let key = self
            .view
            .generations
            .iter()
            .find(|entry| entry.statement.g == generation)
            .and_then(|entry| self.local_key(&entry.statement));
        let Some(key) = key else {
            tracing::warn!(
                code = "sealed_record_key_missing",
                generation,
                "Keeping a queued Host delivery for an unavailable key"
            );
            return Ok(DeliveryOutcome::Deferred);
        };
        let recipients = if matches!(purpose, "rpc.introduce" | "rpc.notificationKey") {
            let state = host.state().await?;
            if state.view.rotation_pending
                || state.recipients.removal_revision != delivery.removal_revision
                || !state.view.generations.iter().any(|row| {
                    row.state == KeyGenerationState::Active && row.statement.g == generation
                })
            {
                return Ok(DeliveryOutcome::Deferred);
            }
            if !state
                .recipients
                .devices
                .iter()
                .any(|recipient| recipient.device_id == delivery.device_id)
            {
                return Ok(DeliveryOutcome::Rejected);
            }
            Some(state.recipients)
        } else {
            None
        };
        match purpose {
            "rpc.inviteKey" => {
                let Ok(value) = open_value::<InviteKey>(
                    key,
                    host.daemon,
                    generation,
                    purpose,
                    &delivery.sealed,
                ) else {
                    return Ok(DeliveryOutcome::Rejected);
                };
                let Ok(key) = decode(&value.confirm_key) else {
                    return Ok(DeliveryOutcome::Rejected);
                };
                remember_invitation(host.database, value.invite_id, &key).await?;
            }
            "rpc.notificationKey" => {
                let Ok(value) = open_value::<NotificationKeyDelivery>(
                    key,
                    host.daemon,
                    generation,
                    purpose,
                    &delivery.sealed,
                ) else {
                    return Ok(DeliveryOutcome::Rejected);
                };
                if value.device_id != delivery.device_id {
                    return Ok(DeliveryOutcome::Rejected);
                }
                let Ok(der) = super::sealed_push::notification_key(&value.notification_key) else {
                    return Ok(DeliveryOutcome::Rejected);
                };
                let Some(language) = stoa_text::Language::parse(&value.language) else {
                    return Ok(DeliveryOutcome::Rejected);
                };
                sqlx::query(
                    "INSERT INTO e2e_notification_keys (installation_id, device_id, key, language)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT(installation_id) DO UPDATE SET device_id = excluded.device_id,
                        key = excluded.key, language = excluded.language",
                )
                .bind(value.installation_id.to_string())
                .bind(value.device_id.to_string())
                .bind(der)
                .bind(language.tag())
                .execute(host.database)
                .await?;
            }
            "rpc.shareKey" => {
                let Ok(share) = open_value::<ShareKeyDelivery>(
                    key,
                    host.daemon,
                    generation,
                    purpose,
                    &delivery.sealed,
                ) else {
                    return Ok(DeliveryOutcome::Rejected);
                };
                let Ok(key) = decode::<32>(&share.key) else {
                    return Ok(DeliveryOutcome::Rejected);
                };
                let inserted = sqlx::query(
                    "INSERT INTO e2e_share_keys (key_share_id, key)
                     SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM e2e_share_key_ends WHERE key_share_id = ?)
                     ON CONFLICT(key_share_id) DO UPDATE SET key = excluded.key
                     WHERE e2e_share_keys.key = excluded.key",
                ).bind(share.key_share_id.to_string()).bind(key.as_slice())
                .bind(share.key_share_id.to_string()).execute(host.database).await?;
                if inserted.rows_affected() == 0 {
                    return Ok(DeliveryOutcome::Rejected);
                }
            }
            "rpc.introduce" => {
                let Ok(value) = open_value::<Introduction>(
                    key,
                    host.daemon,
                    generation,
                    purpose,
                    &delivery.sealed,
                ) else {
                    return Ok(DeliveryOutcome::Rejected);
                };
                if value.device_id != delivery.device_id {
                    return Ok(DeliveryOutcome::Rejected);
                }
                let recipients = recipients.expect("introduction recipients");
                if !recipient_key_matches(&recipients, value.device_id, &value.encryption_key)
                    || point(&value.encryption_key).is_err()
                {
                    return Ok(DeliveryOutcome::Rejected);
                }
                if !register_device(
                    host.database,
                    value.device_id,
                    &value.encryption_key,
                    "introduce",
                )
                .await?
                {
                    return Ok(DeliveryOutcome::Rejected);
                }
                self.supply_envelopes(
                    host,
                    value.device_id,
                    &value.encryption_key,
                    recipients.removal_revision,
                )
                .await?;
            }
            _ => return Ok(DeliveryOutcome::Rejected),
        }
        Ok(DeliveryOutcome::Accepted)
    }
}

/// KeyRecipients supplies the immutable enrollment key. The invitation proof or sealed
/// introduction authorizes registering only that exact key.
fn recipient_key_matches(recipients: &KeyRecipients, device_id: Uuid, key: &str) -> bool {
    let matches = recipients
        .devices
        .iter()
        .any(|entry| entry.device_id == device_id && entry.encryption_key.as_deref() == Some(key));
    if !matches {
        tracing::warn!(code = "device_key_mismatch", "Host enrollment rejected");
    }
    matches
}

async fn register_device(
    database: &SqlitePool,
    device_id: Uuid,
    encryption_key: &str,
    source: &str,
) -> DaemonResult<bool> {
    let result = sqlx::query(
        "INSERT INTO e2e_devices (device_id, encryption_key, source) VALUES (?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET encryption_key = excluded.encryption_key
         WHERE e2e_devices.encryption_key = excluded.encryption_key",
    )
    .bind(device_id.to_string())
    .bind(encryption_key)
    .bind(source)
    .execute(database)
    .await?;
    Ok(result.rows_affected() == 1)
}

pub(crate) async fn remember_invitation(
    database: &SqlitePool,
    invite_id: Uuid,
    key: &Key,
) -> DaemonResult<()> {
    let mut tx = database.begin().await?;
    sqlx::query(
        "DELETE FROM e2e_invite_keys WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO e2e_invite_keys (invite_id, confirm_key, expires_at)
         VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days', '+10 minutes'))
         ON CONFLICT(invite_id) DO NOTHING",
    )
    .bind(invite_id.to_string())
    .bind(key.as_slice())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use stoa_protocol::KeyRecipient;

    #[test]
    fn first_pair_and_introduction_require_the_same_key_as_the_server() {
        let device_id = Uuid::now_v7();
        let without_key = Uuid::now_v7();
        let recipients = KeyRecipients {
            devices: vec![
                KeyRecipient {
                    device_id,
                    encryption_key: Some("server-key".into()),
                },
                KeyRecipient {
                    device_id: without_key,
                    encryption_key: None,
                },
            ],
            removal_revision: 0,
            removals: Vec::new(),
        };
        assert!(!recipient_key_matches(&recipients, device_id, "different"));
        assert!(!recipient_key_matches(
            &recipients,
            without_key,
            "server-key"
        ));
        assert!(!recipient_key_matches(
            &recipients,
            Uuid::now_v7(),
            "server-key"
        ));
        assert!(recipient_key_matches(&recipients, device_id, "server-key"));
    }

    async fn earlier_registration_survives_reordered_delivery(first: &str, late: &str) {
        let database = crate::db::test_pool().await;
        let id = Uuid::now_v7();
        assert!(
            register_device(&database, id, "original", first)
                .await
                .unwrap()
        );
        assert!(
            !register_device(&database, id, "different", late)
                .await
                .unwrap()
        );
        assert!(
            register_device(&database, id, "original", late)
                .await
                .unwrap()
        );
        let saved: (String, String) =
            sqlx::query_as("SELECT encryption_key, source FROM e2e_devices WHERE device_id = ?")
                .bind(id.to_string())
                .fetch_one(&database)
                .await
                .unwrap();
        assert_eq!(saved, ("original".into(), first.into()));
        assert!(
            sqlx::query("UPDATE e2e_devices SET encryption_key = 'different' WHERE device_id = ?")
                .bind(id.to_string())
                .execute(&database)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn late_pair_hello_cannot_replace_an_introduced_device_key() {
        earlier_registration_survives_reordered_delivery("introduce", "pair").await;
    }

    #[tokio::test]
    async fn reordered_introductions_cannot_replace_a_device_key() {
        earlier_registration_survives_reordered_delivery("pair", "introduce").await;
        earlier_registration_survives_reordered_delivery("introduce", "introduce").await;
    }
    #[tokio::test]
    async fn rotation_reseals_in_batches_and_retires_only_generations_with_the_matching_local_key()
    {
        use axum::{Router, extract::Request, response::IntoResponse};
        use std::sync::{Arc, Mutex};
        let daemon = DaemonId::new();
        let old = [7; 32];
        let active = [8; 32];
        let row = |g, key, state| stoa_protocol::HostKeyGeneration {
            statement: KeyGenerationStatement {
                g,
                removal_revision: 0,
                previous_active: 0,
                commitment: URL_SAFE_NO_PAD.encode(commitment(key, daemon, g)),
                signature: String::new(),
            },
            state,
            envelope: None,
            envelope_source: None,
        };
        let view = HostKeyView {
            identity_key: None,
            rotation_pending: false,
            generation_floor: 0,
            keys_missing: false,
            generations: vec![
                row(1, &old, KeyGenerationState::Retiring),
                row(2, &old, KeyGenerationState::Retiring),
                row(3, &old, KeyGenerationState::Retiring),
                row(4, &active, KeyGenerationState::Active),
            ],
        };
        let trace = Arc::new(Mutex::new(Vec::new()));
        // Generation 3's first page: two values that do not fit one batch together, then more
        // small ones than one batch holds.
        let record = |index: usize, clear: String| stoa_protocol::HostSealedRecord {
            address: stoa_protocol::HostSealedAddress {
                site: "workspaceName".into(),
                row: index.to_string(),
            },
            sealed: seal_value(&old, daemon, 3, "workspace.name", &clear).unwrap(),
            tag_basis: None,
        };
        let page: Vec<_> = (0..302)
            .map(|index| {
                record(
                    index,
                    if index < 2 {
                        "x".repeat(300 * 1024)
                    } else {
                        index.to_string()
                    },
                )
            })
            .collect();
        let pages = Arc::new(Mutex::new(vec![page.clone()]));
        let batches = Arc::new(Mutex::new(
            Vec::<Vec<stoa_protocol::HostSealedUpdate>>::new(),
        ));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api = ServerApi::new(
            format!("http://{}/", listener.local_addr().unwrap())
                .parse()
                .unwrap(),
        )
        .unwrap();
        let router = Router::new().fallback({
            let trace = trace.clone();
            let view = view.clone();
            let (pages, batches) = (pages.clone(), batches.clone());
            move |request: Request| {
                trace.lock().unwrap().push(request.uri().to_string());
                let view = view.clone();
                let path = request.uri().path().to_owned();
                let (pages, batches) = (pages.clone(), batches.clone());
                async move {
                    if path.ends_with("/sealed") {
                        if request.method() == axum::http::Method::GET {
                            let page = pages.lock().unwrap().pop().unwrap_or_default();
                            return axum::Json(page).into_response();
                        }
                        let body = axum::body::to_bytes(request.into_body(), usize::MAX)
                            .await
                            .unwrap();
                        batches
                            .lock()
                            .unwrap()
                            .push(serde_json::from_slice(&body).unwrap());
                        return axum::http::StatusCode::NO_CONTENT.into_response();
                    }
                    if path.ends_with("/key-state") {
                        return axum::Json(stoa_protocol::HostKeyState {
                            view,
                            recipients: KeyRecipients {
                                devices: vec![],
                                removal_revision: 0,
                                removals: vec![],
                            },
                        })
                        .into_response();
                    }
                    if request.method() == axum::http::Method::GET {
                        axum::Json(Vec::<stoa_protocol::HostSealedRecord>::new()).into_response()
                    } else {
                        axum::http::StatusCode::NO_CONTENT.into_response()
                    }
                }
            }
        });
        let _server = stoa_transport::AbortTask(tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        }));
        let mut keys = HostKeys {
            file: KeyFile {
                identity: [0; 32],
                sent_prepare: None,
                relay_statement: Some(view.generations[3].statement.clone()),
                generations: BTreeMap::from([(2, [42; 32]), (3, old), (4, active)]),
            },
            path: "unused-fixture".into(),
            view,
            identity_key: String::new(),
            identity_point: [0; 65],
            daemon,
        };
        let database = crate::db::test_pool().await;
        let host = KeyHost {
            daemon,
            api: &api,
            credential: "fixture",
            database: &database,
        };
        keys.rotate_stored_values(&host).await.unwrap();
        let queued = |g| HostDelivery {
            id: Uuid::now_v7(),
            bundle_id: Uuid::now_v7(),
            device_id: Uuid::now_v7(),
            removal_revision: 0,
            sealed: format!("e1.{g}.rpc.inviteKey.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
                .try_into()
                .unwrap(),
        };
        assert!(matches!(
            keys.delivery(&host, &queued(1)).await.unwrap(),
            DeliveryOutcome::Deferred
        ));
        assert!(matches!(
            keys.delivery(&host, &queued(2)).await.unwrap(),
            DeliveryOutcome::Deferred
        ));
        assert!(matches!(
            keys.delivery(&host, &queued(3)).await.unwrap(),
            DeliveryOutcome::Rejected
        ));
        keys.file.generations.insert(4, [42; 32]);
        assert!(keys.relay_key().active.is_none());
        keys.rotate_stored_values(&host).await.unwrap();
        assert!(keys.local_key(keys.active_statement().unwrap()).is_none());
        let routes = trace.lock().unwrap();
        let batches = batches.lock().unwrap();
        assert_eq!(
            batches.iter().map(Vec::len).collect::<Vec<_>>(),
            [1, 256, 45]
        );
        for (update, record) in batches.iter().flatten().zip(&page) {
            assert_eq!(update.address, record.address);
            assert_eq!(update.previous, record.sealed);
            assert_eq!(update.sealed.parts().0, 4);
        }
        let sealed = format!("/api/daemons/{daemon}/sealed");
        assert_eq!(
            *routes,
            [
                format!("/api/daemons/{daemon}/sealed?generation=3"),
                sealed.clone(),
                sealed.clone(),
                sealed,
                format!("/api/daemons/{daemon}/sealed?generation=3"),
                format!("/api/daemons/{daemon}/key-generations/3/retire"),
                format!("/api/daemons/{daemon}/key-state"),
            ]
        );
    }
}
