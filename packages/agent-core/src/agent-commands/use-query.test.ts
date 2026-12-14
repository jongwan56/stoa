import { type CommandLister, listNativeCommands } from "@stoa/agent-core/native-command-catalog";
import { expect, test, vi } from "vitest";

type Reply = Awaited<ReturnType<CommandLister["listCommands"]>>;
const accepted: Reply = {
  agentId: "",
  requestId: "discovery-42",
  error: null,
  commands: [{ name: "review", description: "Review changes", argumentHint: "" }],
};

function host(reply = accepted) {
  const listCommands = vi.fn<CommandLister["listCommands"]>().mockResolvedValue(reply);
  return { listCommands };
}

test.each([
  { agentId: "retained-session" },
  { agentId: "", draftConfig: { provider: "codex", cwd: "/work/topic", modeId: "full-access" } },
])(
  "command discovery addresses the draft configuration or retained session $agentId",
  async (scope) => {
    const client = host();
    expect(await listNativeCommands({ client, ...scope })).toBe(accepted.commands);
    expect(client.listCommands).toHaveBeenCalledExactlyOnceWith(scope);
  },
);

test("a Host discovery failure surfaces to the observer rather than reporting an empty catalog", async () => {
  const client = host({ ...accepted, commands: [], error: "Cannot load commands while offline" });
  await expect(listNativeCommands({ client, agentId: "retained-session" })).rejects.toThrow(
    "Cannot load commands while offline",
  );
});
