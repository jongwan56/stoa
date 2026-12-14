import { commandCatalogKey, commandCatalogsOf } from "@stoa/agent-core/command-catalog-cache";
import { resourceKeyId } from "@stoa/agent-core/resource";
import { expect, test } from "vitest";

const serverId = "host-west";
const setup = { provider: "codex", cwd: "/work/project", model: "gpt-5.4" } as const;
const id = (location: Parameters<typeof commandCatalogKey>[0]) =>
  resourceKeyId(commandCatalogKey(location));

test("drafts that would start the same agent share a catalog; sessions keep their own", () => {
  expect(id({ serverId, agentId: "", draftConfig: setup })).toBe(
    id({ serverId, agentId: "other-pane", draftConfig: { ...setup } }),
  );
  expect(id({ serverId, agentId: "", draftConfig: { ...setup, model: "gpt-5.5" } })).not.toBe(
    id({ serverId, agentId: "", draftConfig: setup }),
  );
  expect(id({ serverId, agentId: "a" })).not.toBe(id({ serverId, agentId: "b" }));
  expect(id({ serverId, agentId: "a" })).not.toBe(
    id({ serverId, agentId: "a", draftConfig: setup }),
  );
});

test("a Windows checkout written either way shares its catalog", () => {
  const at = (cwd: string) =>
    id({ serverId, agentId: "", draftConfig: { provider: "claude", cwd } });
  expect(at("C:\\Users\\Casey Lee\\checkout")).toBe(at("C:/Users/Casey Lee/checkout"));
});

test("every catalog of a Host sits under its root, apart from other Hosts'", () => {
  const root = commandCatalogsOf(serverId);
  for (const key of [
    commandCatalogKey({ serverId, agentId: "a" }),
    commandCatalogKey({ serverId, agentId: "", draftConfig: setup }),
  ])
    expect(key.slice(0, root.length)).toEqual(root);
  expect(commandCatalogsOf("host-east")).not.toEqual(root);
});
