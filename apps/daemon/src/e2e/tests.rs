use std::{convert::Infallible, io::Read};

use hpke::{
    Deserializable, Kem, OpModeS, Serializable,
    aead::AesGcm256,
    kdf::HkdfSha256,
    kem::DhP256HkdfSha256,
    rand_core::{TryCryptoRng, TryRng, utils},
};
use p256::{
    SecretKey, ecdsa::SigningKey, elliptic_curve::sec1::ToSec1Point, pkcs8::EncodePublicKey,
};
use serde_json::{Value, json};
use stoa_domain::PaneId;

use super::*;

const VECTORS: &str = include_str!("vectors.json");

// The RFC's fixed IKM is consumed by HPKE's DeriveKeyPair. This RNG is test-only.
struct FixtureRng<'a>(&'a [u8]);

impl TryRng for FixtureRng<'_> {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
        utils::next_word_via_fill(self)
    }

    fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
        utils::next_word_via_fill(self)
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Self::Error> {
        self.0.read_exact(dst).unwrap();
        Ok(())
    }
}

impl TryCryptoRng for FixtureRng<'_> {}

fn hex(data: &str) -> Vec<u8> {
    assert_eq!(data.len() % 2, 0);
    (0..data.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&data[index..index + 2], 16).unwrap())
        .collect()
}

fn fixed_hpke_seal(recipient: &[u8], ikm: &[u8], info: &[u8], aad: &[u8], plain: &[u8]) -> Vec<u8> {
    type Kem = DhP256HkdfSha256;
    let recipient = <Kem as hpke::Kem>::PublicKey::from_bytes(recipient).unwrap();
    let mut rng = FixtureRng(ikm);
    let (enc, ciphertext) = hpke::single_shot_seal_with_rng::<AesGcm256, HkdfSha256, Kem>(
        &OpModeS::Base,
        &recipient,
        info,
        plain,
        aad,
        &mut rng,
    )
    .unwrap();
    assert!(rng.0.is_empty());
    [enc.to_bytes().as_slice(), &ciphertext].concat()
}

#[test]
fn hpke_rfc9180_base_p256_aes256_gcm() {
    // RFC 9180 Appendix A's linked TestVectors JSON, frozen at this revision:
    // https://github.com/cfrg/draft-irtf-cfrg-hpke/blob/5f503c564da00b0687b3de75f1dfbdfc4079ad31/test-vectors.json
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let rfc = &vectors["rfc9180"];
    let get = |name: &str| hex(rfc[name].as_str().unwrap());
    let wrapped = [get("enc"), get("ct")].concat();
    let recipient_scalar = get("skRm").try_into().unwrap();
    assert_eq!(
        identity::open_hpke(&recipient_scalar, &get("info"), &get("aad"), &wrapped).unwrap(),
        get("pt")
    );
    assert_eq!(
        fixed_hpke_seal(
            &get("pkRm"),
            &get("ikmE"),
            &get("info"),
            &get("aad"),
            &get("pt")
        ),
        wrapped,
    );
}

#[test]
fn shared_e2e_vectors() {
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let regenerate = std::env::var_os("STOA_UPDATE_E2E_VECTORS").is_some();
    let expected_signature =
        (!regenerate).then(|| vectors["stoa"]["statement"]["signature"].as_str().unwrap());
    let vector = stoa_vector(expected_signature);
    if regenerate {
        let fixture = json!({ "rfc9180": vectors["rfc9180"], "stoa": vector });
        std::fs::write(
            concat!(env!("CARGO_MANIFEST_DIR"), "/src/e2e/vectors.json"),
            serde_json::to_string_pretty(&fixture).unwrap() + "\n",
        )
        .unwrap();
    } else {
        assert_eq!(vectors["stoa"], vector);
    }
}

fn stoa_vector(expected_signature: Option<&str>) -> Value {
    let encode = |bytes: &[u8]| URL_SAFE_NO_PAD.encode(bytes);
    let parse_uuid = |value: &str| value.parse::<Uuid>().unwrap();

    let daemon = DaemonId::from_uuid(parse_uuid("3e9584f8-29f5-4a87-86f4-19126fbab060"));
    let invite = parse_uuid("e66f102a-86dd-4174-aad8-1725583e69fa");
    let device = parse_uuid("754dfd8d-30b3-49fe-95e8-3747f9b26e70");
    let key_share_id = parse_uuid("ea7feab8-0201-447e-b91c-c03e360145c7");
    let pane = PaneId::from_uuid(parse_uuid("43655e15-e28c-48d7-bcb5-f8b379457189"));
    let attachment = parse_uuid("085712cb-f6c2-4d48-a092-4f8e3c2df947");
    let session_id = parse_uuid("c376094e-e64b-403d-a891-a8c54465a927");
    let generation = 3;
    let revision = (1u64 << 53) + 1;
    let previous = 2;
    let purpose = "rpc.inviteKey";
    let host_key = [0x10; 32];
    let value_salt = [0x11; 16];
    let invite_secret = [0x12; 32];
    let share_secret = [0x13; 32];
    let record_key = [0x14; 32];
    let record_salt = [0x15; 16];
    let client_salt = [0x20; 16];
    let host_salt = [0x21; 16];
    let device_nonce = [0x22; 16];
    let host_nonce = [0x23; 16];

    let value = json!({"title": "Stoa 키"});
    let plain = serde_json::to_vec(&value).unwrap();
    let sealed =
        seal_value_bytes(&host_key, &value_salt, daemon, generation, purpose, &plain).unwrap();
    assert_eq!(
        open_value::<Value>(&host_key, daemon, generation, purpose, &sealed).unwrap(),
        value
    );
    assert!(open_value::<Value>(&host_key, daemon, generation, "workspace.name", &sealed).is_err());
    let tag = sealed_tag(
        &host_key,
        daemon,
        generation,
        "tag.session",
        &[b"codex", b"session-123"],
    )
    .unwrap();
    let key_commitment = commitment(&host_key, daemon, generation);

    let recipient_scalar = [0x42; 32];
    let recipient = SecretKey::from_slice(&recipient_scalar)
        .unwrap()
        .public_key();
    let recipient_point = recipient.to_sec1_point(false);
    let recipient_point: &[u8; 65] = recipient_point.as_bytes().try_into().unwrap();
    let ikm = [0x29; 32];
    let (ephemeral_private, ephemeral) = DhP256HkdfSha256::derive_keypair(&ikm);
    let info = envelope_info(daemon, generation, device);
    let envelope = fixed_hpke_seal(recipient_point, &ikm, &info, b"", &host_key);
    assert_eq!(
        open_envelope(&recipient_scalar, &info, &envelope).unwrap(),
        host_key
    );
    let fresh = seal_envelope(recipient_point, &info, &host_key).unwrap();
    assert_ne!(fresh, envelope);
    assert_eq!(
        open_envelope(&recipient_scalar, &info, &fresh).unwrap(),
        host_key
    );

    let identity = SigningKey::from_slice(&[0x32; 32]).unwrap();
    let identity_public = identity.verifying_key();
    let identity_point = identity_public.to_sec1_point(false);
    let statement = generation_statement(daemon, generation, revision, previous, &key_commitment);
    let signature = match expected_signature {
        Some(signature) => URL_SAFE_NO_PAD.decode(signature).unwrap(),
        None => sign_generation(&identity, &statement).to_vec(),
    };
    verify_generation(identity_public, &statement, &signature).unwrap();
    assert!(verify_generation(identity_public, b"other", &signature).is_err());

    let confirm_key = confirm_key(&invite_secret);
    let transcript = PairTranscript {
        invite_id: invite,
        daemon_id: daemon,
        device_id: device,
        device_point: recipient_point,
        device_nonce: &device_nonce,
    };
    let generations = [(generation, &envelope[..])];
    let identity_bytes = identity_point.as_bytes().try_into().unwrap();
    let mac_d = transcript.mac_device(&confirm_key);
    let mac_h = transcript.mac_host(&confirm_key, &host_nonce, identity_bytes, &generations);
    transcript.verify_device(&confirm_key, &mac_d).unwrap();
    transcript
        .verify_host(
            &confirm_key,
            &host_nonce,
            identity_bytes,
            &generations,
            &mac_h,
        )
        .unwrap();
    assert!(
        transcript
            .verify_host(&confirm_key, &[1; 16], identity_bytes, &generations, &mac_h)
            .is_err()
    );

    let ring_key = ring_key(&invite_secret);
    let ring = seal_ring(&ring_key, &value).unwrap();
    assert_eq!(open_ring::<Value>(&ring_key, &ring).unwrap(), value);

    let share_key = share_key(&share_secret, key_share_id);
    // A fixed 92-byte terminal header, with sealed set, is authenticated byte-for-byte.
    let mut terminal_header = [0u8; 92];
    terminal_header[..8].copy_from_slice(b"STRM\x01\x03\x00\x01");
    terminal_header[8..24].copy_from_slice(pane.as_uuid().as_bytes());
    terminal_header[24..40].copy_from_slice(attachment.as_bytes());
    let agent_header = agent_aad(pane, attachment, "command");
    let terminal = StreamContext {
        kind: StreamKind::Terminal,
        pane_id: pane,
        attachment_id: attachment,
        key_ref: StreamKeyRef::Host {
            daemon_id: daemon,
            generation,
        },
        client_salt,
        host_salt,
    };
    let terminal_key = terminal.key(&host_key, StreamDirection::Down);
    let agent = StreamContext {
        kind: StreamKind::Agent,
        key_ref: StreamKeyRef::Share { key_share_id },
        ..terminal
    };
    let agent_key = agent.key(&share_key, StreamDirection::Up);

    let mut terminal_sealer = StreamSealer::new(&terminal_key);
    let mut terminal_opener = StreamOpener::new(&terminal_key);
    let terminal_frames = [b"line 1\n", b"line 2\n"].map(|line| {
        let frame = terminal_sealer.seal(&terminal_header, line).unwrap();
        assert_eq!(
            terminal_opener.open(&terminal_header, &frame).unwrap(),
            line
        );
        frame
    });
    assert!(
        terminal_opener
            .open(&terminal_header, &terminal_frames[1])
            .is_err()
    );
    let agent_frame = StreamSealer::new(&agent_key)
        .seal(&agent_header, &plain)
        .unwrap();
    assert_eq!(
        StreamOpener::new(&agent_key)
            .open(&agent_header, &agent_frame)
            .unwrap(),
        plain
    );
    let next_attach = StreamContext {
        host_salt: [0x24; 16],
        ..terminal
    };
    assert_ne!(
        next_attach.key(&host_key, StreamDirection::Down),
        terminal_key
    );

    let record = RecordContext {
        session_id,
        index: 1,
        plain_size: 70_001,
    };
    let sealed_record = record
        .seal_with_salt(&record_key, &record_salt, &plain)
        .unwrap();
    assert_eq!(record.open(&record_key, &sealed_record).unwrap(), plain);
    let fresh_record = record.seal(&record_key, &plain).unwrap();
    assert_ne!(&fresh_record[..16], &sealed_record[..16]);
    assert_eq!(record.open(&record_key, &fresh_record).unwrap(), plain);

    json!({
        "daemonId": daemon, "inviteId": invite, "deviceId": device, "keyShareId": key_share_id,
        "paneId": pane, "attachmentId": attachment, "sessionId": session_id,
        "generation": generation, "removalRevision": revision.to_string(), "previousActive": previous,
        "ctx": encode(&ctx(&[b"stoa/e2e/v2/value", daemon.as_uuid().as_bytes(), &generation.to_be_bytes(), purpose.as_bytes()])),
        "value": {
            "hostKey": encode(&host_key), "purpose": purpose, "salt": encode(&value_salt), "plain": value,
            "valueKey": encode(&value_key(&host_key, &value_salt, daemon, generation, purpose)),
            "tagKey": encode(&tag_key(&host_key, daemon, generation)),
            "sealed": sealed, "tag": tag, "commitment": encode(&key_commitment),
        },
        "envelope": {
            "recipientScalar": encode(&recipient_scalar), "recipientPoint": encode(recipient_point),
            "recipientSpki": encode(recipient.to_public_key_der().unwrap().as_bytes()),
            "ephemeralScalar": encode(ephemeral_private.to_bytes().as_slice()),
            "ephemeralPoint": encode(ephemeral.to_bytes().as_slice()),
            "info": encode(&info), "sealed": encode(&envelope),
        },
        "statement": {
            "identityPoint": encode(identity_point.as_bytes()),
            "identitySpki": encode(identity_public.to_public_key_der().unwrap().as_bytes()),
            "bytes": encode(&statement), "signature": encode(&signature),
        },
        "pair": {
            "secret": encode(&invite_secret), "deviceNonce": encode(&device_nonce), "hostNonce": encode(&host_nonce),
            "redeemProof": encode(&redeem_proof(&invite_secret)), "confirmKey": encode(&confirm_key),
            "redeemVerifier": encode(&Sha256::digest(redeem_proof(&invite_secret))),
            "ringKey": encode(&ring_key), "macD": encode(&mac_d), "macH": encode(&mac_h), "ring": encode(&ring),
        },
        "stream": {
            "shareSecret": encode(&share_secret), "shareKey": encode(&share_key),
            "clientSalt": encode(&client_salt), "hostSalt": encode(&host_salt),
            "terminalAad": encode(&terminal_header), "terminalKey": encode(&terminal_key),
            "terminalFrames": terminal_frames.iter().map(|frame| encode(frame)).collect::<Vec<_>>(),
            "agentAad": encode(&agent_header), "agentKey": encode(&agent_key), "agentFrame": encode(&agent_frame),
        },
        "record": {
            "root": encode(&record_key), "salt": encode(&record_salt), "index": record.index.to_string(),
            "plainSize": record.plain_size.to_string(), "key": encode(&record.key(&record_key, &record_salt)),
            "sealed": encode(&sealed_record),
        },
    })
}

#[test]
fn terminal_stream_binds_the_header_and_changes_keys_when_an_offer_is_replayed() {
    use stoa_protocol::{TerminalFrame, TerminalFrameKind};

    let root = [8; 32];
    let mut context = StreamContext {
        kind: StreamKind::Terminal,
        pane_id: PaneId::new(),
        attachment_id: Uuid::now_v7(),
        key_ref: StreamKeyRef::Host {
            daemon_id: DaemonId::from_uuid(Uuid::now_v7()),
            generation: 1,
        },
        client_salt: [1; 16],
        host_salt: [2; 16],
    };
    let mut terminal = TerminalStream::new(&root, &context);
    let mut output = TerminalFrame::new(TerminalFrameKind::Output, context.pane_id);
    output.attachment_id = context.attachment_id;
    output.payload = vec![1, 2, 3];
    let sealed = terminal.seal(output.clone()).unwrap();
    assert!(sealed.sealed);
    assert_eq!(
        StreamOpener::new(&context.key(&root, StreamDirection::Down))
            .open(&sealed.header(), &sealed.payload)
            .unwrap(),
        output.payload
    );
    let old_key = context.key(&root, StreamDirection::Down);
    context.host_salt = [3; 16];
    let mut retry = TerminalStream::new(&root, &context);
    assert_ne!(old_key, context.key(&root, StreamDirection::Down));
    assert_ne!(retry.seal(output).unwrap().payload, sealed.payload);

    let mut incoming = TerminalFrame::new(TerminalFrameKind::Input, context.pane_id);
    assert!(retry.open(incoming.clone()).is_err());
    incoming.attachment_id = context.attachment_id;
    incoming.sealed = true;
    incoming.payload = StreamSealer::new(&context.key(&root, StreamDirection::Up))
        .seal(&incoming.header(), &[42])
        .unwrap();
    incoming.sequence = 1;
    assert!(retry.open(incoming).is_err());
}
