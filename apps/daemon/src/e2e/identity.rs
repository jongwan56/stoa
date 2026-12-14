use hpke::{
    Deserializable, OpModeR, OpModeS, Serializable, aead::AesGcm256, kdf::HkdfSha256,
    kem::DhP256HkdfSha256,
};
use p256::ecdsa::{
    Signature, SigningKey, VerifyingKey,
    signature::{Signer, Verifier},
};

use super::*;

type Kem = DhP256HkdfSha256;
type HpkePublicKey = <Kem as hpke::Kem>::PublicKey;
type HpkePrivateKey = <Kem as hpke::Kem>::PrivateKey;
type EncappedKey = <Kem as hpke::Kem>::EncappedKey;
const POINT_LEN: usize = 65;

pub fn envelope_info(daemon_id: DaemonId, generation: u32, device_id: Uuid) -> Vec<u8> {
    ctx(&[
        b"stoa/e2e/v2/host-key",
        daemon_id.as_uuid().as_bytes(),
        &generation.to_be_bytes(),
        device_id.as_bytes(),
    ])
}

pub fn seal_envelope(
    recipient_point: &[u8; POINT_LEN],
    info: &[u8],
    key: &Key,
) -> Result<Vec<u8>, CryptoError> {
    let recipient = HpkePublicKey::from_bytes(recipient_point).map_err(|_| CryptoError::Format)?;
    let (enc, ciphertext) = hpke::single_shot_seal::<AesGcm256, HkdfSha256, Kem>(
        &OpModeS::Base,
        &recipient,
        info,
        key,
        b"",
    )
    .map_err(|_| CryptoError::Authentication)?;
    Ok([enc.to_bytes().as_slice(), &ciphertext].concat())
}

pub fn open_envelope(
    recipient_scalar: &Key,
    info: &[u8],
    envelope: &[u8],
) -> Result<Key, CryptoError> {
    if envelope.len() != POINT_LEN + 32 + TAG_LEN {
        return Err(CryptoError::Format);
    }
    open_hpke(recipient_scalar, info, b"", envelope)?
        .try_into()
        .map_err(|_| CryptoError::Format)
}

pub(super) fn open_hpke(
    recipient_scalar: &Key,
    info: &[u8],
    aad: &[u8],
    envelope: &[u8],
) -> Result<Vec<u8>, CryptoError> {
    let (enc, ciphertext) = envelope
        .split_first_chunk::<POINT_LEN>()
        .ok_or(CryptoError::Format)?;
    let enc = EncappedKey::from_bytes(enc).map_err(|_| CryptoError::Format)?;
    let recipient =
        HpkePrivateKey::from_bytes(recipient_scalar).map_err(|_| CryptoError::Format)?;
    hpke::single_shot_open::<AesGcm256, HkdfSha256, Kem>(
        &OpModeR::Base,
        &recipient,
        &enc,
        info,
        ciphertext,
        aad,
    )
    .map_err(|_| CryptoError::Authentication)
}

pub fn generation_statement(
    daemon_id: DaemonId,
    generation: u32,
    removal_revision: u64,
    previous_active: u32,
    commitment: &Key,
) -> Vec<u8> {
    ctx(&[
        b"stoa/e2e/v2/generation",
        daemon_id.as_uuid().as_bytes(),
        &generation.to_be_bytes(),
        &removal_revision.to_be_bytes(),
        &previous_active.to_be_bytes(),
        commitment,
    ])
}

pub fn sign_generation(identity: &SigningKey, statement: &[u8]) -> [u8; 64] {
    let signature: Signature = identity.sign(statement);
    signature.to_bytes().into()
}

pub fn verify_generation(
    identity: &VerifyingKey,
    statement: &[u8],
    signature: &[u8],
) -> Result<(), CryptoError> {
    let signature = Signature::from_slice(signature).map_err(|_| CryptoError::Format)?;
    identity
        .verify(statement, &signature)
        .map_err(|_| CryptoError::Authentication)
}

/// Fields shared by both halves of the invitation proof.
pub struct PairTranscript<'a> {
    pub invite_id: Uuid,
    pub daemon_id: DaemonId,
    pub device_id: Uuid,
    pub device_point: &'a [u8; POINT_LEN],
    pub device_nonce: &'a Salt,
}

impl PairTranscript<'_> {
    fn transcript(&self, label: &[u8], host: &[&[u8]]) -> Vec<u8> {
        let daemon_id = self.daemon_id.as_uuid();
        let common: &[&[u8]] = &[
            label,
            self.invite_id.as_bytes(),
            daemon_id.as_bytes(),
            self.device_id.as_bytes(),
            self.device_point,
            self.device_nonce,
        ];
        ctx(&[common, host].concat())
    }

    fn device_mac(&self, key: &Key) -> Hmac<Sha256> {
        mac(key, &self.transcript(b"stoa/e2e/v2/pair/device", &[]))
    }

    fn host_mac(
        &self,
        key: &Key,
        host_nonce: &Salt,
        identity_point: &[u8; POINT_LEN],
        generations: &[(u32, &[u8])],
    ) -> Hmac<Sha256> {
        let mut hash = Sha256::new();
        for (generation, envelope) in generations {
            hash.update(generation.to_be_bytes());
            hash.update(envelope);
        }
        let digest = hash.finalize();
        mac(
            key,
            &self.transcript(
                b"stoa/e2e/v2/pair/host",
                &[host_nonce, identity_point, &digest],
            ),
        )
    }

    pub fn mac_device(&self, key: &Key) -> Key {
        self.device_mac(key).finalize().into_bytes().into()
    }

    pub fn verify_device(&self, key: &Key, proof: &Key) -> Result<(), CryptoError> {
        self.device_mac(key)
            .verify_slice(proof)
            .map_err(|_| CryptoError::Authentication)
    }

    pub fn mac_host(
        &self,
        key: &Key,
        host_nonce: &Salt,
        identity_point: &[u8; POINT_LEN],
        generations: &[(u32, &[u8])],
    ) -> Key {
        self.host_mac(key, host_nonce, identity_point, generations)
            .finalize()
            .into_bytes()
            .into()
    }

    pub fn verify_host(
        &self,
        key: &Key,
        host_nonce: &Salt,
        identity_point: &[u8; POINT_LEN],
        generations: &[(u32, &[u8])],
        proof: &Key,
    ) -> Result<(), CryptoError> {
        self.host_mac(key, host_nonce, identity_point, generations)
            .verify_slice(proof)
            .map_err(|_| CryptoError::Authentication)
    }
}
