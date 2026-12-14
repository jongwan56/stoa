use stoa_domain::PaneId;

use super::*;

const COUNTER_LIMIT: u64 = 1 << 48;

#[derive(Clone, Copy)]
pub enum StreamKind {
    Terminal,
    Agent,
}

#[derive(Clone, Copy)]
pub enum StreamDirection {
    Up,
    Down,
}

#[derive(Clone, Copy)]
pub enum StreamKeyRef {
    Host {
        daemon_id: DaemonId,
        generation: u32,
    },
    Share {
        key_share_id: Uuid,
    },
}

pub struct StreamContext {
    pub kind: StreamKind,
    pub pane_id: PaneId,
    pub attachment_id: Uuid,
    pub key_ref: StreamKeyRef,
    pub client_salt: Salt,
    pub host_salt: Salt,
}

impl StreamContext {
    pub fn key(&self, root: &Key, direction: StreamDirection) -> Key {
        let kind: &[u8] = match self.kind {
            StreamKind::Terminal => b"terminal",
            StreamKind::Agent => b"agent",
        };
        let direction: &[u8] = match direction {
            StreamDirection::Up => b"up",
            StreamDirection::Down => b"down",
        };
        let key_ref = match self.key_ref {
            StreamKeyRef::Host {
                daemon_id,
                generation,
            } => ctx(&[
                b"host",
                daemon_id.as_uuid().as_bytes(),
                &generation.to_be_bytes(),
            ]),
            StreamKeyRef::Share { key_share_id } => ctx(&[b"share", key_share_id.as_bytes()]),
        };
        let mut salt = [0; 32];
        salt[..16].copy_from_slice(&self.client_salt);
        salt[16..].copy_from_slice(&self.host_salt);
        derive(
            root,
            &salt,
            &[
                b"stoa/e2e/v2/stream",
                kind,
                direction,
                self.pane_id.as_uuid().as_bytes(),
                self.attachment_id.as_bytes(),
                &key_ref,
            ],
        )
    }
}

pub fn agent_aad(pane_id: PaneId, attachment_id: Uuid, kind: &str) -> Vec<u8> {
    ctx(&[
        b"stoa/e2e/v2/agent-frame",
        pane_id.as_uuid().as_bytes(),
        attachment_id.as_bytes(),
        kind.as_bytes(),
    ])
}

struct StreamCounter {
    cipher: Aes256Gcm,
    next: u64,
}

impl StreamCounter {
    fn new(key: &Key) -> Self {
        Self {
            cipher: Aes256Gcm::new(key.into()),
            next: 0,
        }
    }

    fn advance(&mut self, counter: u64) -> Result<Nonce, CryptoError> {
        if self.next >= COUNTER_LIMIT || self.next != counter {
            self.next = COUNTER_LIMIT;
            return Err(CryptoError::Counter);
        }
        self.next += 1;
        let mut nonce = [0; 12];
        nonce[4..].copy_from_slice(&counter.to_be_bytes());
        Ok(nonce)
    }
}

pub struct StreamSealer(StreamCounter);

impl StreamSealer {
    pub fn new(key: &Key) -> Self {
        Self(StreamCounter::new(key))
    }

    pub fn seal(&mut self, aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let counter = self.0.next;
        let nonce = self.0.advance(counter)?;
        let ciphertext = gcm_seal(&self.0.cipher, &nonce, aad, plaintext)?;
        Ok([counter.to_be_bytes().as_slice(), &ciphertext].concat())
    }
}

pub struct StreamOpener(StreamCounter);

impl StreamOpener {
    pub fn new(key: &Key) -> Self {
        Self(StreamCounter::new(key))
    }

    pub fn open(&mut self, aad: &[u8], frame: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let result = self.open_next(aad, frame);
        if result.is_err() {
            self.0.next = COUNTER_LIMIT;
        }
        result
    }

    fn open_next(&mut self, aad: &[u8], frame: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let (counter, ciphertext) = frame.split_first_chunk().ok_or(CryptoError::Format)?;
        let nonce = self.0.advance(u64::from_be_bytes(*counter))?;
        gcm_open(&self.0.cipher, &nonce, aad, ciphertext)
    }
}

/// The Host end of a Terminal stream, shared by every carrier.
pub struct TerminalStream {
    inbound: StreamOpener,
    outbound: StreamSealer,
}

impl TerminalStream {
    pub fn new(root: &Key, context: &StreamContext) -> Self {
        Self {
            inbound: StreamOpener::new(&context.key(root, StreamDirection::Up)),
            outbound: StreamSealer::new(&context.key(root, StreamDirection::Down)),
        }
    }

    pub fn seal(
        &mut self,
        mut frame: stoa_protocol::TerminalFrame,
    ) -> Result<stoa_protocol::TerminalFrame, CryptoError> {
        if frame.sealed
            || !frame.kind.requires_stream_seal()
            || frame.payload.len() > stoa_protocol::TERMINAL_MAX_SEALED_PLAINTEXT
        {
            return Err(CryptoError::Format);
        }
        frame.sealed = true;
        frame.payload = self.outbound.seal(&frame.header(), &frame.payload)?;
        Ok(frame)
    }

    pub fn open(
        &mut self,
        mut frame: stoa_protocol::TerminalFrame,
    ) -> Result<stoa_protocol::TerminalFrame, CryptoError> {
        if !frame.sealed || !frame.kind.requires_stream_seal() {
            return Err(CryptoError::Format);
        }
        frame.payload = self.inbound.open(&frame.header(), &frame.payload)?;
        frame.sealed = false;
        Ok(frame)
    }
}

#[derive(Clone, Copy)]
pub struct RecordContext {
    pub session_id: Uuid,
    pub index: u64,
    pub plain_size: u64,
}

impl RecordContext {
    fn parts(&self, label: &[u8]) -> Vec<u8> {
        ctx(&[
            label,
            self.session_id.as_bytes(),
            &self.index.to_be_bytes(),
            &self.plain_size.to_be_bytes(),
        ])
    }

    pub(super) fn key(&self, key: &Key, salt: &Salt) -> Key {
        let mut output = [0; 32];
        Hkdf::<Sha256>::new(Some(salt), key)
            .expand(&self.parts(b"stoa/e2e/v2/record"), &mut output)
            .expect("32-byte HKDF output");
        output
    }

    pub fn seal(&self, key: &Key, plain: &[u8]) -> Result<Vec<u8>, CryptoError> {
        self.seal_with_salt(key, &rand::random(), plain)
    }

    pub(super) fn seal_with_salt(
        &self,
        key: &Key,
        salt: &Salt,
        plain: &[u8],
    ) -> Result<Vec<u8>, CryptoError> {
        let key = self.key(key, salt);
        let cipher = Aes256Gcm::new((&key).into());
        let encrypted = gcm_seal(
            &cipher,
            &ZERO_NONCE,
            &self.parts(b"stoa/e2e/v2/record-aad"),
            plain,
        )?;
        Ok([salt.as_slice(), &encrypted].concat())
    }

    pub fn open(&self, key: &Key, record: &[u8]) -> Result<Vec<u8>, CryptoError> {
        let (salt, ciphertext) = record.split_first_chunk().ok_or(CryptoError::Format)?;
        let key = self.key(key, salt);
        let cipher = Aes256Gcm::new((&key).into());
        gcm_open(
            &cipher,
            &ZERO_NONCE,
            &self.parts(b"stoa/e2e/v2/record-aad"),
            ciphertext,
        )
    }
}
