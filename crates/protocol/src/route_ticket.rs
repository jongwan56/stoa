//! One-use route tickets. The Server hands the ticket only to the browser and sends the Daemon its
//! `ticketHash` (`AuthorizeTerminalRoute`, `AuthorizeAgentRoute`); the Daemon hashes the ticket the
//! browser presents and consumes the matching grant, so both sides must compute the same value.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};

/// The `ticketHash` of a route ticket: its SHA-256 in unpadded base64url.
pub fn route_ticket_hash(ticket: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(ticket.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    // A Server and a Daemon of different versions must agree on these exact values.
    #[test]
    fn ticket_hash_is_unpadded_base64url_sha256() {
        assert_eq!(
            route_ticket_hash(""),
            "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU"
        );
        assert_eq!(
            route_ticket_hash("one-time-ticket"),
            "dUsEij2C-sizsgg40kpuGJPnBUMPJGZrFbuHfMp2uPE"
        );
    }
}
