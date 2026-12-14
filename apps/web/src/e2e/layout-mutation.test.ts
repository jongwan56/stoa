import { expect, test, vi } from "vitest";
import {
  validateMutationRequest,
  validateStoredMutationRequest,
} from "../generated/protocol-validators";
import type { StoredPaneContent } from "../generated/v3-stored-mutation.schema";
import { importRootKey } from "./crypto";
import { encodeLayoutMutation } from "./layout-mutation";
import { openValue } from "./values";

const sourcePaneId = crypto.randomUUID();
const newPaneId = crypto.randomUUID();
const tabId = crypto.randomUUID();
const request = { clientId: crypto.randomUUID(), mutationId: crypto.randomUUID() };

test.each([
  {
    type: "tabSplitPane",
    tabId,
    paneId: sourcePaneId,
    newPaneId,
    axis: "horizontal",
    ratio: 5000,
    content: { type: "git" },
  },
  {
    type: "tabCreate",
    tabId,
    paneId: newPaneId,
    workspaceId: crypto.randomUUID(),
    sourcePaneId,
    name: "Codex",
    content: { type: "agentDraft", provider: "codex" },
  },
] as const)("uses Host-prepared content for a non-terminal $type", async (command) => {
  const host = {
    root: await importRootKey(new Uint8Array(32)),
    generation: 1,
    daemonId: crypto.randomUUID(),
  };
  const storedContent: StoredPaneContent = {
    structure: command.type === "tabCreate" ? { type: "work", sourcePaneId } : { type: "git" },
    sealed: "e1.1.pane.content.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    sessionTag: null,
    subagentTag: null,
  };
  const preparePane = vi.fn(async () => storedContent);
  const mutation = { ...request, command };
  expect(validateMutationRequest(mutation), JSON.stringify(validateMutationRequest.errors)).toBe(
    true,
  );
  const encoded = await encodeLayoutMutation(mutation, async () => host, preparePane);

  expect(preparePane).toHaveBeenCalledExactlyOnceWith({
    newPaneId,
    sourcePaneId,
    content: command.content,
  });
  expect(encoded.command).toMatchObject({ type: command.type, content: storedContent });
  if (command.type === "tabCreate") {
    if (encoded.command.type !== "tabCreate" || !encoded.command.name) {
      throw new Error("Expected a Tab with a sealed name");
    }
    await expect(
      openValue(host.root, host.daemonId, host.generation, "tab.name", encoded.command.name),
    ).resolves.toBe("Codex");
  }
  expect(
    validateStoredMutationRequest(encoded),
    JSON.stringify(validateStoredMutationRequest.errors),
  ).toBe(true);
});

test("seals a Tab's new Workspace name as a Workspace name", async () => {
  const host = {
    root: await importRootKey(new Uint8Array(32)),
    generation: 1,
    daemonId: crypto.randomUUID(),
  };
  const mutation = {
    ...request,
    command: {
      type: "tabMoveToNewWorkspace",
      workspaceId: crypto.randomUUID(),
      tabId,
      newWorkspaceId: crypto.randomUUID(),
      name: "Workspace 2",
    },
  } as const;
  expect(validateMutationRequest(mutation), JSON.stringify(validateMutationRequest.errors)).toBe(
    true,
  );
  const encoded = await encodeLayoutMutation(mutation, async () => host);
  if (encoded.command.type !== "tabMoveToNewWorkspace" || !encoded.command.name) {
    throw new Error("Expected a Workspace with a sealed name");
  }
  await expect(
    openValue(host.root, host.daemonId, host.generation, "workspace.name", encoded.command.name),
  ).resolves.toBe("Workspace 2");
  expect(
    validateStoredMutationRequest(encoded),
    JSON.stringify(validateStoredMutationRequest.errors),
  ).toBe(true);
});
