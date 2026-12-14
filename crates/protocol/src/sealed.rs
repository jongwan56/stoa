use std::fmt;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};

/// Limits apply to the encoded sealed value, including its header.
pub const MAX_SEALED_LEN: usize = 22 * 1024 * 1024 + 64 * 1024;
pub const SEALED_JSON_ENVELOPE_BYTES: usize = 64 * 1024;
pub const MAX_SEALED_REQUEST_BYTES: usize = MAX_SEALED_LEN + SEALED_JSON_ENVELOPE_BYTES;
pub const MAX_SEALED_REPLACEMENT_BYTES: usize = 2 * MAX_SEALED_LEN + SEALED_JSON_ENVELOPE_BYTES;
const SALT_AND_TAG_LEN: usize = 32;
const TAG_LEN: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidSealed;

impl fmt::Display for InvalidSealed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("invalid sealed value or tag")
    }
}

impl std::error::Error for InvalidSealed {}

/// An opaque, versioned value. Only endpoints have the key to authenticate its contents.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(try_from = "String", into = "String")]
pub struct Sealed(String);

impl Sealed {
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Generation, purpose and encoded salt‖ciphertext‖tag.
    #[must_use]
    pub fn parts(&self) -> (u32, &str, &str) {
        parse_value(&self.0).expect("Sealed was validated when constructed")
    }
}

fn parse_value(value: &str) -> Option<(u32, &str, &str)> {
    let (generation, rest) = value.strip_prefix("e1.")?.split_once('.')?;
    let (purpose, payload) = rest.rsplit_once('.')?;
    let mut bytes = purpose.bytes();
    if !bytes.next()?.is_ascii_lowercase()
        || !bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'.')
    {
        return None;
    }
    Some((parse_generation(generation)?, purpose, payload))
}

fn parse_generation(value: &str) -> Option<u32> {
    if !value.as_bytes().first()?.is_ascii_digit()
        || value.starts_with('0')
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    value.parse().ok()
}

impl TryFrom<String> for Sealed {
    type Error = InvalidSealed;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        if value.len() > MAX_SEALED_LEN {
            return Err(InvalidSealed);
        }
        let (_, _, payload) = parse_value(&value).ok_or(InvalidSealed)?;
        validate_base64(payload)
            .filter(|&len| len >= SALT_AND_TAG_LEN)
            .ok_or(InvalidSealed)?;
        Ok(Self(value))
    }
}

impl From<Sealed> for String {
    fn from(value: Sealed) -> Self {
        value.0
    }
}

/// An opaque, versioned equality tag.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(try_from = "String", into = "String")]
pub struct SealedTag(String);

impl SealedTag {
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    #[must_use]
    pub fn generation(&self) -> u32 {
        let (_, rest) = self.0.split_once('.').expect("validated SealedTag");
        let (generation, _) = rest.split_once('.').expect("validated SealedTag");
        parse_generation(generation).expect("validated SealedTag generation")
    }
}

impl TryFrom<String> for SealedTag {
    type Error = InvalidSealed;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        let (generation, tag) = value
            .strip_prefix("t1.")
            .and_then(|s| s.split_once('.'))
            .ok_or(InvalidSealed)?;
        parse_generation(generation).ok_or(InvalidSealed)?;
        if tag.len() != 22 || validate_base64(tag) != Some(TAG_LEN) {
            return Err(InvalidSealed);
        }
        Ok(Self(value))
    }
}

impl From<SealedTag> for String {
    fn from(value: SealedTag) -> Self {
        value.0
    }
}

/// Validate canonical base64url without allocating a decoded copy of the payload.
fn validate_base64(value: &str) -> Option<usize> {
    let tail_len = value.len() % 4;
    if tail_len == 1 {
        return None;
    }
    let (groups, tail) = value.split_at(value.len() - tail_len);
    if !groups
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let mut decoded_tail = [0; 3];
    let tail_bytes = URL_SAFE_NO_PAD.decode_slice(tail, &mut decoded_tail).ok()?;
    Some(groups.len() / 4 * 3 + tail_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sealed_wire_types_validate_on_deserialization() {
        let payload = URL_SAFE_NO_PAD.encode([0; 33]);
        let valid = format!("e1.7.rpc.inviteKey.{payload}");
        let sealed: Sealed = serde_json::from_value(serde_json::json!(valid)).unwrap();
        assert_eq!(sealed.parts(), (7, "rpc.inviteKey", payload.as_str()));
        for invalid in [
            format!("e1.0.rpc.{payload}"),
            format!("e1.01.rpc.{payload}"),
            format!("e1.4294967296.rpc.{payload}"),
            format!("e1.7.Rpc.{payload}"),
            format!("e1.7.rpc-error.{payload}"),
            format!("e1.7.rpc.{payload}="),
            "e1.7.rpc.AA".to_owned(),
            "plaintext".to_owned(),
            format!("e1.1.rpc.{}", "A".repeat(MAX_SEALED_LEN)),
        ] {
            assert!(serde_json::from_value::<Sealed>(serde_json::json!(invalid)).is_err());
        }
        let valid = format!("t1.7.{}", URL_SAFE_NO_PAD.encode([0; 16]));
        assert_eq!(SealedTag::try_from(valid.clone()).unwrap().as_str(), valid);
        assert!(SealedTag::try_from(valid[..valid.len() - 1].to_owned() + "B").is_err());
        assert!(SealedTag::try_from("t1.7.AA".to_owned()).is_err());
    }
}
