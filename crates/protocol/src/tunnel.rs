//! Bounded byte streams for Host-local HTTP and WebSocket connections. Transport routes carry
//! these frames unchanged; unlike terminal output, disconnected streams are never replayed.
use uuid::Uuid;

pub const TUNNEL_MAX_PAYLOAD: usize = 64 * 1024;
pub const TUNNEL_HEADER_LEN: usize = 27;
pub const ROUTE_TICKET_LIFETIME_SECONDS: u64 = 30;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum TunnelKind {
    Open = 1,
    Ready = 2,
    Data = 3,
    Eof = 4,
    Close = 5,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TunnelFrame {
    pub kind: TunnelKind,
    pub stream_id: Uuid,
    pub port: u16,
    pub payload: Vec<u8>,
}

impl TunnelFrame {
    pub fn new(kind: TunnelKind, stream_id: Uuid) -> Self {
        Self {
            kind,
            stream_id,
            port: 0,
            payload: Vec::new(),
        }
    }

    pub fn encode(&self) -> Result<Vec<u8>, &'static str> {
        self.validate()?;
        let mut bytes = Vec::with_capacity(TUNNEL_HEADER_LEN + self.payload.len());
        bytes.extend_from_slice(b"STB1");
        bytes.push(self.kind as u8);
        bytes.extend_from_slice(self.stream_id.as_bytes());
        bytes.extend_from_slice(&self.port.to_be_bytes());
        bytes.extend_from_slice(&(self.payload.len() as u32).to_be_bytes());
        bytes.extend_from_slice(&self.payload);
        Ok(bytes)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, &'static str> {
        if bytes.len() < TUNNEL_HEADER_LEN || &bytes[..4] != b"STB1" {
            return Err("invalid tunnel header");
        }
        let kind = match bytes[4] {
            1 => TunnelKind::Open,
            2 => TunnelKind::Ready,
            3 => TunnelKind::Data,
            4 => TunnelKind::Eof,
            5 => TunnelKind::Close,
            _ => return Err("invalid tunnel kind"),
        };
        let length = u32::from_be_bytes(bytes[23..27].try_into().unwrap()) as usize;
        if length > TUNNEL_MAX_PAYLOAD || bytes.len() != TUNNEL_HEADER_LEN + length {
            return Err("invalid tunnel payload length");
        }
        let frame = Self {
            kind,
            stream_id: Uuid::from_slice(&bytes[5..21]).map_err(|_| "invalid stream ID")?,
            port: u16::from_be_bytes(bytes[21..23].try_into().unwrap()),
            payload: bytes[TUNNEL_HEADER_LEN..].to_vec(),
        };
        frame.validate()?;
        Ok(frame)
    }

    fn validate(&self) -> Result<(), &'static str> {
        if self.stream_id.is_nil()
            || self.payload.len() > TUNNEL_MAX_PAYLOAD
            || (self.kind == TunnelKind::Open) != (self.port != 0)
            || (self.kind != TunnelKind::Data && !self.payload.is_empty())
        {
            return Err("invalid tunnel frame");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trip_and_reject_malformed_frames() {
        let mut frame = TunnelFrame::new(TunnelKind::Open, Uuid::now_v7());
        frame.port = 3000;
        assert_eq!(
            TunnelFrame::decode(&frame.encode().unwrap()).unwrap(),
            frame
        );
        frame.kind = TunnelKind::Data;
        assert!(frame.encode().is_err());
        frame.port = 0;
        frame.payload = vec![42; TUNNEL_MAX_PAYLOAD];
        let bytes = frame.encode().unwrap();
        assert_eq!(TunnelFrame::decode(&bytes).unwrap(), frame);
        assert!(TunnelFrame::decode(&bytes[..bytes.len() - 1]).is_err());
        frame.payload.push(1);
        assert!(frame.encode().is_err());
    }
}
