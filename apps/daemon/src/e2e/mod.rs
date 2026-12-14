//! End-to-end primitives for the Daemon. The Server has only the protocol's opaque wire types.

use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde::{Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use stoa_domain::DaemonId;
use stoa_protocol::{InvalidSealed, Sealed, SealedTag};
use uuid::Uuid;

mod identity;
pub(crate) mod keys;
pub(crate) mod notices;
pub(crate) mod placement_names;
pub(crate) mod sealed_push;
pub(crate) mod stored_pane;
pub use keys::request_reset_from_cli;
mod stream;

pub use identity::*;
pub use stream::*;

pub type Key = [u8; 32];
pub type Salt = [u8; 16];
type Nonce = [u8; 12];
const ZERO_NONCE: Nonce = [0; 12];
const TAG_LEN: usize = 16;
const RING_LABEL: &[u8] = b"stoa/e2e/v2/pair/ring";

#[derive(Debug, thiserror::Error)]
pub enum CryptoError {
    #[error("invalid E2E wire value")]
    Format,
    #[error("E2E authentication failed")]
    Authentication,
    #[error("E2E stream counter is out of order or exhausted")]
    Counter,
    #[error("invalid E2E JSON")]
    Json(#[from] serde_json::Error),
}

impl From<InvalidSealed> for CryptoError {
    fn from(_: InvalidSealed) -> Self {
        Self::Format
    }
}

pub fn ctx(parts: &[&[u8]]) -> Vec<u8> {
    let mut data = Vec::with_capacity(parts.iter().map(|part| 4 + part.len()).sum());
    for part in parts {
        data.extend_from_slice(
            &u32::try_from(part.len())
                .expect("context item fits u32")
                .to_be_bytes(),
        );
        data.extend_from_slice(part);
    }
    data
}

fn derive(ikm: &[u8], salt: &[u8], info: &[&[u8]]) -> Key {
    let mut key = [0; 32];
    Hkdf::<Sha256>::new(Some(salt), ikm)
        .expand(&ctx(info), &mut key)
        .expect("32-byte HKDF output");
    key
}

fn mac(key: &Key, data: &[u8]) -> Hmac<Sha256> {
    let mut hmac = <Hmac<Sha256> as hmac::KeyInit>::new_from_slice(key).expect("32-byte HMAC key");
    hmac.update(data);
    hmac
}

fn gcm_seal(
    cipher: &Aes256Gcm,
    nonce: &Nonce,
    aad: &[u8],
    plain: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    cipher
        .encrypt(nonce.into(), Payload { msg: plain, aad })
        .map_err(|_| CryptoError::Format)
}

fn gcm_open(
    cipher: &Aes256Gcm,
    nonce: &Nonce,
    aad: &[u8],
    ciphertext: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    cipher
        .decrypt(
            nonce.into(),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| CryptoError::Authentication)
}

fn value_key(key: &Key, salt: &Salt, daemon_id: DaemonId, generation: u32, purpose: &str) -> Key {
    derive(
        key,
        salt,
        &[
            b"stoa/e2e/v2/value",
            daemon_id.as_uuid().as_bytes(),
            &generation.to_be_bytes(),
            purpose.as_bytes(),
        ],
    )
}

fn value_aad(daemon_id: DaemonId, generation: u32, purpose: &str) -> Vec<u8> {
    ctx(&[
        b"stoa/e2e/v2/value-aad",
        daemon_id.as_uuid().as_bytes(),
        &generation.to_be_bytes(),
        purpose.as_bytes(),
    ])
}

pub fn seal_value(
    key: &Key,
    daemon_id: DaemonId,
    generation: u32,
    purpose: &str,
    value: &impl Serialize,
) -> Result<Sealed, CryptoError> {
    seal_json(
        key,
        daemon_id,
        generation,
        purpose,
        &serde_json::to_vec(value)?,
    )
}

/// Seal an already serialized JSON value with a fresh salt for this delivery.
pub(crate) fn seal_json(
    key: &Key,
    daemon_id: DaemonId,
    generation: u32,
    purpose: &str,
    json: &[u8],
) -> Result<Sealed, CryptoError> {
    seal_value_bytes(key, &rand::random(), daemon_id, generation, purpose, json)
}

fn seal_value_bytes(
    key: &Key,
    salt: &Salt,
    daemon_id: DaemonId,
    generation: u32,
    purpose: &str,
    plain: &[u8],
) -> Result<Sealed, CryptoError> {
    let key = value_key(key, salt, daemon_id, generation, purpose);
    let aad = value_aad(daemon_id, generation, purpose);
    let cipher = Aes256Gcm::new((&key).into());
    let encrypted = gcm_seal(&cipher, &ZERO_NONCE, &aad, plain)?;
    let data = URL_SAFE_NO_PAD.encode([salt.as_slice(), encrypted.as_slice()].concat());
    Ok(format!("e1.{generation}.{purpose}.{data}").try_into()?)
}

pub fn open_value<T: DeserializeOwned>(
    key: &Key,
    daemon_id: DaemonId,
    generation: u32,
    purpose: &str,
    value: &Sealed,
) -> Result<T, CryptoError> {
    Ok(serde_json::from_slice(&open_value_bytes(
        key, daemon_id, generation, purpose, value,
    )?)?)
}

fn open_value_bytes(
    key: &Key,
    daemon_id: DaemonId,
    generation: u32,
    purpose: &str,
    value: &Sealed,
) -> Result<Vec<u8>, CryptoError> {
    let (actual_generation, actual_purpose, payload) = value.parts();
    if actual_generation != generation || actual_purpose != purpose {
        return Err(CryptoError::Format);
    }
    let payload = URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|_| CryptoError::Format)?;
    let (salt, encrypted) = payload.split_first_chunk().ok_or(CryptoError::Format)?;
    let key = value_key(key, salt, daemon_id, generation, purpose);
    let cipher = Aes256Gcm::new((&key).into());
    gcm_open(
        &cipher,
        &ZERO_NONCE,
        &value_aad(daemon_id, generation, purpose),
        encrypted,
    )
}

fn tag_key(key: &Key, daemon_id: DaemonId, generation: u32) -> Key {
    derive(
        key,
        daemon_id.as_uuid().as_bytes(),
        &[b"stoa/e2e/v2/tag", &generation.to_be_bytes()],
    )
}

pub fn sealed_tag(
    key: &Key,
    daemon_id: DaemonId,
    generation: u32,
    purpose: &str,
    values: &[&[u8]],
) -> Result<SealedTag, CryptoError> {
    let parts = [&[purpose.as_bytes()][..], values].concat();
    let digest = mac(&tag_key(key, daemon_id, generation), &ctx(&parts))
        .finalize()
        .into_bytes();
    let tag = URL_SAFE_NO_PAD.encode(&digest[..TAG_LEN]);
    Ok(format!("t1.{generation}.{tag}").try_into()?)
}

pub fn commitment(key: &Key, daemon_id: DaemonId, generation: u32) -> Key {
    derive(
        key,
        daemon_id.as_uuid().as_bytes(),
        &[b"stoa/e2e/v2/commit", &generation.to_be_bytes()],
    )
}

pub fn share_key(secret: &Key, key_share_id: Uuid) -> Key {
    derive(secret, key_share_id.as_bytes(), &[b"stoa/e2e/v2/share"])
}

pub fn redeem_proof(secret: &Key) -> Key {
    derive(secret, b"", &[b"stoa/e2e/v2/pair/redeem"])
}

pub fn confirm_key(secret: &Key) -> Key {
    derive(secret, b"", &[b"stoa/e2e/v2/pair/confirm"])
}

pub fn ring_key(secret: &Key) -> Key {
    derive(secret, b"", &[RING_LABEL])
}

pub fn seal_ring(key: &Key, ring: &impl Serialize) -> Result<Vec<u8>, CryptoError> {
    let cipher = Aes256Gcm::new(key.into());
    gcm_seal(
        &cipher,
        &ZERO_NONCE,
        &ctx(&[RING_LABEL]),
        &serde_json::to_vec(ring)?,
    )
}

pub fn open_ring<T: DeserializeOwned>(key: &Key, ring: &[u8]) -> Result<T, CryptoError> {
    let cipher = Aes256Gcm::new(key.into());
    Ok(serde_json::from_slice(&gcm_open(
        &cipher,
        &ZERO_NONCE,
        &ctx(&[RING_LABEL]),
        ring,
    )?)?)
}

#[cfg(test)]
mod tests;
