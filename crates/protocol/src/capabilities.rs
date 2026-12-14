//! Every capability name the control connections exchange. `Hello` and `Welcome` carry them as
//! plain strings that the peer compares exactly, so a changed value silently turns its feature off
//! against every peer built before the change. The test below pins each one to its wire string.
//!
//! A message type the peer does not know ends the connection, so each side sends a newer message
//! only after the peer advertised the capability that gates it.

// Daemon `Hello`: the loopback listeners the Daemon runs, each with its port. Web client `Hello`
// and Server `Welcome` carry no capability yet; a message or relay added later is announced there.

/// Advertised as `terminalLoopback:<port>` (see [`loopback_capability`]): the Daemon's direct
/// Terminal listener on `127.0.0.1`.
pub const TERMINAL_LOOPBACK_CAPABILITY: &str = "terminalLoopback";
/// Advertised as `agentLoopbackV1:<port>` (see [`loopback_capability`]): the Daemon's direct
/// Agent listener on `127.0.0.1`.
pub const AGENT_DIRECT_CAPABILITY: &str = "agentLoopbackV1";

/// The `<name>:<port>` capability a Daemon advertises a loopback listener with.
pub fn loopback_capability(name: &str, port: u16) -> String {
    format!("{name}:{port}")
}

/// The port of a `<name>:<port>` capability, or `None` when `capability` is not one.
pub fn loopback_port(name: &str, capability: &str) -> Option<u16> {
    capability
        .strip_prefix(name)?
        .strip_prefix(':')?
        .parse()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Changing a wire string here is a protocol change, never a rename.
    #[test]
    fn capabilities_keep_their_wire_strings() {
        macro_rules! pinned {
            ($($constant:ident => $wire:literal,)+) => {
                [$((stringify!($constant), $constant, $wire)),+]
            };
        }
        let pinned = pinned! {
            TERMINAL_LOOPBACK_CAPABILITY => "terminalLoopback",
            AGENT_DIRECT_CAPABILITY => "agentLoopbackV1",
        };
        for (_, constant, wire) in pinned {
            assert_eq!(constant, wire);
        }
        // Every capability this file declares is pinned, so a new one cannot be left out.
        let declared: std::collections::BTreeSet<&str> = include_str!("capabilities.rs")
            .lines()
            .filter_map(|line| line.strip_prefix("pub const ")?.split_once(':'))
            .map(|(name, _)| name)
            .collect();
        let pinned: std::collections::BTreeSet<&str> =
            pinned.iter().map(|(name, _, _)| *name).collect();
        assert_eq!(declared, pinned);
    }

    #[test]
    fn loopback_capabilities_carry_their_port() {
        let terminal = loopback_capability(TERMINAL_LOOPBACK_CAPABILITY, 57_324);
        assert_eq!(terminal, "terminalLoopback:57324");
        assert_eq!(
            loopback_capability(AGENT_DIRECT_CAPABILITY, 57_325),
            "agentLoopbackV1:57325"
        );
        assert_eq!(
            loopback_port(TERMINAL_LOOPBACK_CAPABILITY, &terminal),
            Some(57_324)
        );
        assert_eq!(
            loopback_port(AGENT_DIRECT_CAPABILITY, "agentLoopbackV1:0"),
            Some(0)
        );
        for other in [
            "terminalLoopback",
            "terminalLoopback:",
            "terminalLoopback57324",
            "terminalLoopback:65536",
            "terminalLoopback: 57324",
            "agentLoopbackV1:57325",
            "xterminalLoopback:57324",
        ] {
            assert_eq!(loopback_port(TERMINAL_LOOPBACK_CAPABILITY, other), None);
        }
    }
}
