//! What a Daemon's control connection advertised in its Hello.
use stoa_protocol::{AGENT_DIRECT_CAPABILITY, TERMINAL_LOOPBACK_CAPABILITY, loopback_port};

/// The loopback listeners a Daemon's Hello advertised, read once when a control connection
/// registers.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct DaemonCapabilities {
    /// The port of the first `terminalLoopback:<port>`: the Daemon's direct Terminal listener.
    pub terminal_loopback: Option<u16>,
    /// The first nonzero port of an `agentLoopbackV1:<port>`: the Daemon's direct Agent listener.
    pub agent_direct: Option<u16>,
}

impl DaemonCapabilities {
    /// Reads a Daemon Hello's capability list; names this Server does not act on are ignored.
    pub fn from_hello(capabilities: &[String]) -> Self {
        Self {
            terminal_loopback: capabilities
                .iter()
                .find_map(|capability| loopback_port(TERMINAL_LOOPBACK_CAPABILITY, capability)),
            agent_direct: capabilities.iter().find_map(|capability| {
                loopback_port(AGENT_DIRECT_CAPABILITY, capability).filter(|port| *port > 0)
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hello(capabilities: &[&str]) -> DaemonCapabilities {
        DaemonCapabilities::from_hello(
            &capabilities
                .iter()
                .map(|value| (*value).to_owned())
                .collect::<Vec<_>>(),
        )
    }

    #[test]
    fn loopback_capabilities_carry_their_port() {
        assert_eq!(hello(&[]), DaemonCapabilities::default());
        // Names this Server does not know change nothing.
        assert_eq!(
            hello(&["e2eKeysV1", "codexAgent", "gitV1"]),
            DaemonCapabilities::default()
        );
        let parsed = hello(&[
            "terminalLoopback",
            "terminalLoopback:57324",
            "terminalLoopback:1",
            "agentLoopbackV1:0",
            "agentLoopbackV1:x",
            "agentLoopbackV1:57325",
            "agentLoopbackV1:2",
        ]);
        // The first well-formed port wins; an Agent listener on port 0 means none.
        assert_eq!(parsed.terminal_loopback, Some(57_324));
        assert_eq!(parsed.agent_direct, Some(57_325));
        assert_eq!(hello(&["terminalLoopback:0"]).terminal_loopback, Some(0));
        assert_eq!(hello(&["agentLoopbackV1:0"]).agent_direct, None);
        assert_eq!(hello(&["agentLoopbackV1"]).agent_direct, None);
    }
}
