// @vitest-environment jsdom

import { effect, root } from "@stoa/view";
import { afterEach, expect, test, vi } from "vitest";
import {
  isLocalServer,
  localFileManagerName,
  openInFileManager,
  revealInFileManager,
  setLocalFileOpener,
  setLocalServer,
} from "../../../packages/agent-core/src/local-files";

afterEach(() => {
  setLocalFileOpener(null);
  setLocalServer("stoa:local", false);
});

test("the Host's reveal target appears only for Panes whose Host is this Desktop app's computer", async () => {
  const seen = new Map<string, unknown>();
  // What the Host's file explorer reads to decide whether to offer "reveal", followed as it changes.
  const dispose = root((dispose) => {
    for (const serverId of ["stoa:local", "stoa:remote"])
      effect(() => {
        seen.set(serverId, {
          isLocalExecution: isLocalServer(serverId),
          fileManager: localFileManagerName(serverId),
        });
      });
    return dispose;
  });
  expect(seen.get("stoa:local")).toEqual({ isLocalExecution: false, fileManager: undefined });
  await expect(openInFileManager("/work")).rejects.toThrow();
  const reveal = vi.fn(async () => {});
  const open = vi.fn(async () => "opened" as const);
  setLocalServer("stoa:local", true);
  setLocalFileOpener({ label: "Finder", open, reveal });
  expect(seen.get("stoa:local")).toEqual({ isLocalExecution: true, fileManager: "Finder" });
  expect(seen.get("stoa:remote")).toEqual({ isLocalExecution: false, fileManager: undefined });
  await revealInFileManager("/work/a.mp4");
  expect(reveal).toHaveBeenCalledWith("/work/a.mp4");
  await openInFileManager("/work");
  expect(open).toHaveBeenCalledWith("/work");
  setLocalFileOpener(null);
  await expect(revealInFileManager("/work/a.mp4")).rejects.toThrow();
  dispose();
});
