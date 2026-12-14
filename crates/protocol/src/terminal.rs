use std::fmt;

use stoa_domain::PaneId;
use uuid::Uuid;

pub const TERMINAL_FRAME_VERSION: u8 = 1;
pub const TERMINAL_HEADER_LEN: usize = 92;
pub const TERMINAL_MAX_PAYLOAD: usize = 64 * 1024;
pub const TERMINAL_SEALED_OVERHEAD: usize = 8 + 16;
/// The plaintext bound that also fits an entire sealed frame on the WebRTC carrier.
pub const TERMINAL_MAX_SEALED_PLAINTEXT: usize =
    TERMINAL_MAX_PAYLOAD - TERMINAL_HEADER_LEN - TERMINAL_SEALED_OVERHEAD;
const SEALED_FLAG: u16 = 1;
pub const TERMINAL_MAX_SNAPSHOT: usize = 256 * 1024;
pub const TERMINAL_SNAPSHOT_HEADER_LEN: usize = 20;
const MAGIC: &[u8; 4] = b"STRM";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum TerminalFrameKind {
    Attach = 1,
    Attached = 2,
    Output = 3,
    Input = 4,
    ResizeClaim = 5,
    ResizeUpdate = 6,
    Exit = 7,
    Ack = 8,
    Error = 9,
    Detach = 10,
    SnapshotStart = 11,
    SnapshotChunk = 12,
    SnapshotEnd = 13,
    RouteAuth = 15,
}

impl TerminalFrameKind {
    #[must_use]
    pub const fn requires_stream_seal(self) -> bool {
        !matches!(self, Self::Attach | Self::Attached | Self::RouteAuth)
    }
}

impl TryFrom<u8> for TerminalFrameKind {
    type Error = TerminalFrameError;

    fn try_from(value: u8) -> Result<Self, TerminalFrameError> {
        match value {
            1 => Ok(Self::Attach),
            2 => Ok(Self::Attached),
            3 => Ok(Self::Output),
            4 => Ok(Self::Input),
            5 => Ok(Self::ResizeClaim),
            6 => Ok(Self::ResizeUpdate),
            7 => Ok(Self::Exit),
            8 => Ok(Self::Ack),
            9 => Ok(Self::Error),
            10 => Ok(Self::Detach),
            11 => Ok(Self::SnapshotStart),
            12 => Ok(Self::SnapshotChunk),
            13 => Ok(Self::SnapshotEnd),
            15 => Ok(Self::RouteAuth),
            _ => Err(TerminalFrameError::UnknownKind(value)),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TerminalSnapshot {
    pub rows: u16,
    pub cols: u16,
    pub raw_tail: Vec<u8>,
    pub state: Vec<u8>,
}

impl TerminalSnapshot {
    pub fn encode(&self) -> Result<Vec<u8>, TerminalFrameError> {
        let total = TERMINAL_SNAPSHOT_HEADER_LEN + self.raw_tail.len() + self.state.len();
        if total > TERMINAL_MAX_SNAPSHOT {
            return Err(TerminalFrameError::SnapshotTooLarge(total));
        }
        let mut output = Vec::with_capacity(total);
        output.extend_from_slice(b"TSNP");
        output.push(1);
        output.push(0);
        output.extend_from_slice(&0_u16.to_be_bytes());
        output.extend_from_slice(&self.rows.to_be_bytes());
        output.extend_from_slice(&self.cols.to_be_bytes());
        output.extend_from_slice(&(self.raw_tail.len() as u32).to_be_bytes());
        output.extend_from_slice(&(self.state.len() as u32).to_be_bytes());
        output.extend_from_slice(&self.raw_tail);
        output.extend_from_slice(&self.state);
        Ok(output)
    }

    pub fn decode(input: &[u8]) -> Result<Self, TerminalFrameError> {
        if input.len() < TERMINAL_SNAPSHOT_HEADER_LEN {
            return Err(TerminalFrameError::SnapshotTooShort(input.len()));
        }
        if &input[..4] != b"TSNP" {
            return Err(TerminalFrameError::InvalidSnapshotMagic);
        }
        if input[4] != 1 {
            return Err(TerminalFrameError::UnsupportedSnapshotVersion(input[4]));
        }
        if input.len() > TERMINAL_MAX_SNAPSHOT {
            return Err(TerminalFrameError::SnapshotTooLarge(input.len()));
        }
        let raw_len =
            u32::from_be_bytes(input[12..16].try_into().expect("snapshot header")) as usize;
        let state_len =
            u32::from_be_bytes(input[16..20].try_into().expect("snapshot header")) as usize;
        let expected = TERMINAL_SNAPSHOT_HEADER_LEN + raw_len + state_len;
        if input.len() != expected {
            return Err(TerminalFrameError::InvalidSnapshotLength {
                expected,
                actual: input.len(),
            });
        }
        Ok(Self {
            rows: u16::from_be_bytes([input[8], input[9]]),
            cols: u16::from_be_bytes([input[10], input[11]]),
            raw_tail: input[20..20 + raw_len].to_vec(),
            state: input[20 + raw_len..].to_vec(),
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TerminalFrame {
    pub kind: TerminalFrameKind,
    pub sealed: bool,
    pub pane_id: PaneId,
    pub attachment_id: Uuid,
    pub generation_id: Uuid,
    pub operation_id: Uuid,
    pub sequence: u64,
    pub auxiliary: u64,
    pub rows: u16,
    pub cols: u16,
    pub payload: Vec<u8>,
}

impl TerminalFrame {
    #[must_use]
    pub fn new(kind: TerminalFrameKind, pane_id: PaneId) -> Self {
        Self {
            kind,
            sealed: false,
            pane_id,
            attachment_id: Uuid::nil(),
            generation_id: Uuid::nil(),
            operation_id: Uuid::nil(),
            sequence: 0,
            auxiliary: 0,
            rows: 0,
            cols: 0,
            payload: Vec::new(),
        }
    }

    pub fn header(&self) -> [u8; TERMINAL_HEADER_LEN] {
        let mut header = [0; TERMINAL_HEADER_LEN];
        header[..4].copy_from_slice(MAGIC);
        header[4] = TERMINAL_FRAME_VERSION;
        header[5] = self.kind as u8;
        let flags = if self.sealed { SEALED_FLAG } else { 0 };
        header[6..8].copy_from_slice(&flags.to_be_bytes());
        header[8..24].copy_from_slice(self.pane_id.as_uuid().as_bytes());
        header[24..40].copy_from_slice(self.attachment_id.as_bytes());
        header[40..56].copy_from_slice(self.generation_id.as_bytes());
        header[56..72].copy_from_slice(self.operation_id.as_bytes());
        header[72..80].copy_from_slice(&self.sequence.to_be_bytes());
        header[80..88].copy_from_slice(&self.auxiliary.to_be_bytes());
        header[88..90].copy_from_slice(&self.rows.to_be_bytes());
        header[90..92].copy_from_slice(&self.cols.to_be_bytes());
        header
    }

    pub fn encode(&self) -> Result<Vec<u8>, TerminalFrameError> {
        if self.payload.len() > TERMINAL_MAX_PAYLOAD {
            return Err(TerminalFrameError::PayloadTooLarge(self.payload.len()));
        }
        let mut output = Vec::with_capacity(TERMINAL_HEADER_LEN + self.payload.len());
        output.extend_from_slice(&self.header());
        output.extend_from_slice(&self.payload);
        Ok(output)
    }

    /// The unsealed attach identifies the key generation and contributes the initiator salt.
    pub fn stream_offer(&self) -> Result<([u8; 16], u32), TerminalFrameError> {
        let Some((salt, generation)) = self.payload.split_first_chunk::<16>() else {
            return Err(TerminalFrameError::InvalidStreamOffer);
        };
        let generation = u32::from_be_bytes(
            generation
                .try_into()
                .map_err(|_| TerminalFrameError::InvalidStreamOffer)?,
        );
        if self.kind != TerminalFrameKind::Attach || self.sealed || generation == 0 {
            return Err(TerminalFrameError::InvalidStreamOffer);
        }
        Ok((*salt, generation))
    }

    pub fn rejected(
        pane_id: PaneId,
        attachment_id: Uuid,
        code: crate::RelayAdmissionError,
    ) -> Self {
        let mut frame = Self::new(TerminalFrameKind::Error, pane_id);
        frame.attachment_id = attachment_id;
        frame.auxiliary = code as u64;
        frame
    }

    pub fn admission_error(&self) -> Option<crate::RelayAdmissionError> {
        if self.kind != TerminalFrameKind::Error || self.sealed || self.attachment_id.is_nil() {
            return None;
        }
        let code = crate::RelayAdmissionError::from_wire(self.auxiliary)?;
        (self == &Self::rejected(self.pane_id, self.attachment_id, code)).then_some(code)
    }

    pub fn decode(input: &[u8]) -> Result<Self, TerminalFrameError> {
        if input.len() < TERMINAL_HEADER_LEN {
            return Err(TerminalFrameError::TooShort(input.len()));
        }
        if &input[..4] != MAGIC {
            return Err(TerminalFrameError::InvalidMagic);
        }
        if input[4] != TERMINAL_FRAME_VERSION {
            return Err(TerminalFrameError::UnsupportedVersion(input[4]));
        }
        let payload_len = input.len() - TERMINAL_HEADER_LEN;
        if payload_len > TERMINAL_MAX_PAYLOAD {
            return Err(TerminalFrameError::PayloadTooLarge(payload_len));
        }
        let flags = u16::from_be_bytes([input[6], input[7]]);
        if flags & !SEALED_FLAG != 0 {
            return Err(TerminalFrameError::InvalidFlags(flags));
        }
        Ok(Self {
            kind: input[5].try_into()?,
            sealed: flags & SEALED_FLAG != 0,
            pane_id: PaneId::from_uuid(uuid_at(input, 8)?),
            attachment_id: uuid_at(input, 24)?,
            generation_id: uuid_at(input, 40)?,
            operation_id: uuid_at(input, 56)?,
            sequence: u64_at(input, 72),
            auxiliary: u64_at(input, 80),
            rows: u16::from_be_bytes([input[88], input[89]]),
            cols: u16::from_be_bytes([input[90], input[91]]),
            payload: input[TERMINAL_HEADER_LEN..].to_vec(),
        })
    }
}

fn uuid_at(input: &[u8], offset: usize) -> Result<Uuid, TerminalFrameError> {
    Uuid::from_slice(&input[offset..offset + 16]).map_err(TerminalFrameError::InvalidUuid)
}

fn u64_at(input: &[u8], offset: usize) -> u64 {
    u64::from_be_bytes(
        input[offset..offset + 8]
            .try_into()
            .expect("fixed header range"),
    )
}

#[derive(Debug)]
pub enum TerminalFrameError {
    TooShort(usize),
    InvalidMagic,
    UnsupportedVersion(u8),
    UnknownKind(u8),
    InvalidFlags(u16),
    InvalidStreamOffer,
    InvalidUuid(uuid::Error),
    PayloadTooLarge(usize),
    SnapshotTooShort(usize),
    InvalidSnapshotMagic,
    UnsupportedSnapshotVersion(u8),
    SnapshotTooLarge(usize),
    InvalidSnapshotLength { expected: usize, actual: usize },
}

impl fmt::Display for TerminalFrameError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooShort(length) => write!(formatter, "terminal frame is too short: {length}"),
            Self::InvalidMagic => formatter.write_str("terminal frame magic is invalid"),
            Self::UnsupportedVersion(version) => {
                write!(formatter, "terminal frame version {version} is unsupported")
            }
            Self::UnknownKind(kind) => write!(formatter, "terminal frame kind {kind} is unknown"),
            Self::InvalidFlags(flags) => {
                write!(formatter, "terminal frame flags are invalid: {flags}")
            }
            Self::InvalidStreamOffer => formatter.write_str("terminal stream offer is invalid"),
            Self::InvalidUuid(error) => {
                write!(formatter, "terminal frame UUID is invalid: {error}")
            }
            Self::PayloadTooLarge(length) => {
                write!(formatter, "terminal frame payload is too large: {length}")
            }
            Self::SnapshotTooShort(length) => {
                write!(formatter, "terminal snapshot is too short: {length}")
            }
            Self::InvalidSnapshotMagic => formatter.write_str("terminal snapshot magic is invalid"),
            Self::UnsupportedSnapshotVersion(version) => {
                write!(
                    formatter,
                    "terminal snapshot version {version} is unsupported"
                )
            }
            Self::SnapshotTooLarge(length) => {
                write!(formatter, "terminal snapshot is too large: {length}")
            }
            Self::InvalidSnapshotLength { expected, actual } => write!(
                formatter,
                "terminal snapshot length is invalid: expected {expected}, got {actual}"
            ),
        }
    }
}

impl std::error::Error for TerminalFrameError {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_round_trips_without_touching_raw_payload() {
        let mut frame = TerminalFrame::new(TerminalFrameKind::Output, PaneId::new());
        frame.attachment_id = Uuid::now_v7();
        frame.generation_id = Uuid::now_v7();
        frame.operation_id = Uuid::now_v7();
        frame.sequence = 42;
        frame.auxiliary = 9;
        frame.rows = 24;
        frame.cols = 80;
        frame.payload = vec![0, 0xff, b'\n'];
        assert_eq!(
            TerminalFrame::decode(&frame.encode().unwrap()).unwrap(),
            frame
        );
    }

    #[test]
    fn rejects_unknown_or_oversized_frames() {
        let frame = TerminalFrame::new(TerminalFrameKind::Input, PaneId::new());
        let mut encoded = frame.encode().unwrap();
        encoded[5] = 99;
        assert!(matches!(
            TerminalFrame::decode(&encoded),
            Err(TerminalFrameError::UnknownKind(99))
        ));
        let mut frame = frame;
        frame.payload = vec![0; TERMINAL_MAX_PAYLOAD + 1];
        assert!(matches!(
            frame.encode(),
            Err(TerminalFrameError::PayloadTooLarge(_))
        ));
    }

    #[test]
    fn snapshot_round_trips_binary_tail_and_formatted_state() {
        let snapshot = TerminalSnapshot {
            rows: 24,
            cols: 80,
            raw_tail: vec![0, 0xff, b'\n'],
            state: b"\x1b[2Jstate".to_vec(),
        };
        assert_eq!(
            TerminalSnapshot::decode(&snapshot.encode().unwrap()).unwrap(),
            snapshot
        );
    }
}
