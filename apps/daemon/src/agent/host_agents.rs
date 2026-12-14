use super::*;
use stoa_protocol::{HostAgentInventory, HostAgentsAction};

impl AgentManager {
    /// The Host's agents, managed directly by the Daemon's provider registry.
    pub async fn host_agents(
        &self,
        action: Option<HostAgentsAction>,
    ) -> DaemonResult<HostAgentInventory> {
        let inventory =
            crate::agent_runtime::registry::host_agents(&self.provider_state_dir, action).await?;
        Ok(serde_json::from_value(inventory)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The settings actions reach the runtime as the Daemon serializes them, and the runtime's
    /// inventory parses as Stoa's Host agents, as the checked-in fixture has both.
    #[test]
    fn settings_actions_and_the_inventory_match_the_runtime_fixture() {
        let fixture = crate::wire_fixtures::agents();
        for action in fixture["actions"].as_array().unwrap() {
            let parsed: HostAgentsAction = serde_json::from_value(action.clone()).unwrap();
            assert_eq!(serde_json::to_value(parsed).unwrap(), *action);
        }
        let agents: Vec<stoa_protocol::HostAgent> =
            serde_json::from_value(fixture["inventory"].clone()).unwrap();
        assert_eq!(serde_json::to_value(&agents).unwrap(), fixture["inventory"]);
    }
}
