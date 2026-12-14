//! Agent notification content that only the receiving app can read. An app that registers a
//! notification key gets each notification's title and preview sealed to
//! it, so neither the Push relay nor FCM sees them; identifiers stay readable so the app can route
//! the tap. The app keeps the private key in Android Keystore.
//!
//! A sealed notification carries `sealedKey`, a fresh AES-256 key wrapped with RSA-OAEP (SHA-1 and
//! MGF1-SHA-1, the padding Android Keystore decrypts on every supported version), and `sealed`, the
//! 12-byte nonce followed by the AES-256-GCM ciphertext and tag of the JSON content. The
//! notification ID is the associated data, so content cannot be replayed as another notification.
//! Both fields are unpadded base64url.

use aws_lc_rs::{
    aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey},
    rsa::{OAEP_SHA1_MGF1SHA1, OaepPublicEncryptingKey, PublicEncryptingKey},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::RngExt;

use crate::error::{DaemonError, DaemonResult};

const KEY_BITS: std::ops::RangeInclusive<usize> = 2048..=4096;

/// The DER of a registered notification key, after checking it is an RSA key of a usable size.
pub fn notification_key(value: &str) -> DaemonResult<Vec<u8>> {
    let invalid = || DaemonError::configuration("invalid notification key");
    let der = URL_SAFE_NO_PAD.decode(value).map_err(|_| invalid())?;
    let key = PublicEncryptingKey::from_der(&der).map_err(|_| invalid())?;
    if !KEY_BITS.contains(&key.key_size_bits()) {
        return Err(invalid());
    }
    Ok(der)
}

/// The `sealedKey` and `sealed` fields of `content` for the app holding `key_der`.
pub fn seal(
    key_der: &[u8],
    notification_id: &str,
    content: &[u8],
) -> DaemonResult<(String, String)> {
    let failed = |_| DaemonError::configuration("notification sealing failed");
    let key = OaepPublicEncryptingKey::new(
        PublicEncryptingKey::from_der(key_der)
            .map_err(|_| DaemonError::configuration("stored notification key is invalid"))?,
    )
    .map_err(failed)?;
    let mut content_key = [0_u8; 32];
    let mut nonce = [0_u8; NONCE_LEN];
    let mut random = rand::rng();
    random.fill(&mut content_key);
    random.fill(&mut nonce);
    let mut wrapped = vec![0_u8; key.ciphertext_size()];
    let wrapped = key
        .encrypt(&OAEP_SHA1_MGF1SHA1, &content_key, &mut wrapped, None)
        .map_err(failed)?;
    let sealing = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &content_key).map_err(failed)?);
    let mut sealed = content.to_vec();
    sealing
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(notification_id.as_bytes()),
            &mut sealed,
        )
        .map_err(failed)?;
    let mut framed = nonce.to_vec();
    framed.extend(sealed);
    Ok((
        URL_SAFE_NO_PAD.encode(wrapped),
        URL_SAFE_NO_PAD.encode(framed),
    ))
}

#[cfg(test)]
pub(crate) mod tests {
    use aws_lc_rs::{
        encoding::AsDer,
        rsa::{KeySize, OaepPrivateDecryptingKey, PrivateDecryptingKey},
    };

    use super::*;

    /// A notification key pair as the app would hold it.
    pub(crate) fn key_pair() -> (PrivateDecryptingKey, String) {
        let private = PrivateDecryptingKey::generate(KeySize::Rsa2048).unwrap();
        let public = private.public_key().as_der().unwrap();
        let encoded = URL_SAFE_NO_PAD.encode(public.as_ref());
        (private, encoded)
    }

    /// What the app does with a sealed notification.
    pub(crate) fn open(
        private: PrivateDecryptingKey,
        notification_id: &str,
        sealed_key: &str,
        sealed: &str,
    ) -> Option<Vec<u8>> {
        let key = OaepPrivateDecryptingKey::new(private).ok()?;
        let wrapped = URL_SAFE_NO_PAD.decode(sealed_key).ok()?;
        let mut content_key = vec![0_u8; key.min_output_size()];
        let content_key = key
            .decrypt(&OAEP_SHA1_MGF1SHA1, &wrapped, &mut content_key, None)
            .ok()?;
        let framed = URL_SAFE_NO_PAD.decode(sealed).ok()?;
        let (nonce, ciphertext) = framed.split_at(NONCE_LEN);
        let opening = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, content_key).ok()?);
        let mut buffer = ciphertext.to_vec();
        let plaintext = opening
            .open_in_place(
                Nonce::try_assume_unique_for_key(nonce).ok()?,
                Aad::from(notification_id.as_bytes()),
                &mut buffer,
            )
            .ok()?;
        Some(plaintext.to_vec())
    }

    #[test]
    fn only_the_key_holder_reads_the_content_of_that_notification() {
        let (private, public) = key_pair();
        let der = notification_key(&public).unwrap();
        let (sealed_key, sealed) = seal(&der, "notification-1", b"{\"title\":\"x\"}").unwrap();
        assert!(!sealed.contains("title"));
        let (other, _) = key_pair();
        assert!(open(other, "notification-1", &sealed_key, &sealed).is_none());
        // Under another notification's identity the content does not open.
        let (private_again, public_again) = key_pair();
        let (key_b, sealed_b) = seal(
            &notification_key(&public_again).unwrap(),
            "notification-1",
            b"x",
        )
        .unwrap();
        assert!(open(private_again, "notification-2", &key_b, &sealed_b).is_none());
        assert_eq!(
            open(private, "notification-1", &sealed_key, &sealed).unwrap(),
            b"{\"title\":\"x\"}"
        );
    }

    #[test]
    fn a_notification_key_must_be_an_rsa_public_key() {
        assert!(notification_key("not base64!").is_err());
        assert!(notification_key(&URL_SAFE_NO_PAD.encode(b"not a key")).is_err());
        let (_, public) = key_pair();
        assert!(notification_key(&public).is_ok());
    }
}
