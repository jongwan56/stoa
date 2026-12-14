// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { expect, test } from "vitest";
import { IdentityProvider, identityStore } from "./components/identity";
import type { Pane, Tab } from "./generated/v3-server-message.schema";
import { HostAgentsContext, hostAgentsState } from "./host-agents";
import {
  directoryName,
  paneLabel,
  publishAgentTitle,
  publishTerminalDirectories,
  tabLabel,
} from "./pane-titles";

test("an agent Pane shows the Host's title before Stoa names it, other Panes their kind", () => {
  // The agent's name comes from the Hosts' reports.
  const hosts = hostAgentsState({
    host: {
      agents: [{ id: "codex", label: "Codex", enabled: true, available: true, custom: false }],
      titles: { enabled: false, agent: "codex", effort: "low" },
    },
  });
  const agent = { id: "agent", content: { type: "rootAgent", provider: "codex" } } as Pane;
  const terminal = { id: "terminal", content: { type: "terminal" } } as Pane;
  function Labels() {
    const agentLabel = paneLabel(() => agent);
    const terminalLabel = paneLabel(() => terminal);
    return <span>{() => `${agentLabel()}|${terminalLabel()}`}</span>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const unmount = mount(
    <HostAgentsContext.Provider value={() => hosts}>
      <Labels />
    </HostAgentsContext.Provider>,
    host,
  );
  expect(host.textContent).toBe("Codex|터미널");
  publishAgentTitle("agent", "Fix the login redirect");
  publishAgentTitle("terminal", "ignored");
  expect(host.textContent).toBe("Fix the login redirect|터미널");
  publishAgentTitle("agent", null);
  expect(host.textContent).toBe("Codex|터미널");
  unmount();
});

test("a Terminal shows its working directory's name, and a Tab its first Pane's title", () => {
  const terminal = { id: "terminal", content: { type: "terminal" } } as Pane;
  const second = { id: "second", content: { type: "terminal" } } as Pane;
  const tab = {
    id: "tab",
    name: "Terminal",
    panes: { second, terminal },
    layout: {
      type: "split",
      axis: "horizontal",
      ratio: 5000,
      first: { type: "leaf", paneId: "terminal" },
      second: { type: "leaf", paneId: "second" },
    },
  } as unknown as Tab;
  const named = { ...tab, id: "named", name: "Release work" } as Tab;
  const identity = identityStore();
  function Labels() {
    const pane = paneLabel(() => terminal);
    const tabTitle = tabLabel(() => tab);
    const namedTitle = tabLabel(() => named);
    return <span>{() => `${pane()}|${tabTitle()}|${namedTitle()}`}</span>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const unmount = mount(
    <IdentityProvider store={identity}>
      <Labels />
    </IdentityProvider>,
    host,
  );
  expect(host.textContent).toBe("터미널|터미널|Release work");
  publishTerminalDirectories({ terminal: "~/Develop/stoa", second: "/tmp" });
  expect(host.textContent).toBe("stoa|stoa|Release work");
  publishTerminalDirectories({ terminal: "~" });
  expect(host.textContent).toBe("~|~|Release work");
  publishTerminalDirectories({});
  expect(host.textContent).toBe("터미널|터미널|Release work");
  unmount();
});

test("a directory's name is its last segment", () => {
  expect(directoryName("~")).toBe("~");
  expect(directoryName("/")).toBe("/");
  expect(directoryName("~/Develop/stoa/")).toBe("stoa");
  expect(directoryName("C:\\Users\\me\\project")).toBe("project");
});
