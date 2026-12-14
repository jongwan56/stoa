// @vitest-environment jsdom
import {
  APP_SETTINGS_KEY,
  readPaneSettings,
  savePaneSettings,
} from "@stoa/agent-core/pane-settings";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// What the Host App kept in a browser's localStorage, one value per key as written, with no
// prefix or encoding: the Pane's settings beside drafts and other strings.
const KEPT: Record<string, string> = {
  [APP_SETTINGS_KEY]: JSON.stringify({
    theme: "auto",
    language: "system",
    sendBehavior: "steer",
    chatDisplay: "full",
    alwaysExpandReasoning: true,
    syntaxTheme: "one",
  }),
  "stoa-drafts": JSON.stringify({
    version: 1,
    drafts: { "agent:stoa:pane:agent": { text: '초안 ✍️\n\t"quotes" \\  ', attachments: [] } },
  }),
  "key with spaces and ünïcödé 🔑": "lone surrogate \ud800 kept as written",
};

beforeEach(() => {
  localStorage.clear();
  for (const [key, value] of Object.entries(KEPT)) localStorage.setItem(key, value);
});
afterEach(() => vi.restoreAllMocks());

function everything() {
  return Object.fromEntries(
    Array.from({ length: localStorage.length }, (_, index) => {
      const key = localStorage.key(index) ?? "";
      return [key, localStorage.getItem(key)];
    }),
  );
}

test("the Pane reads the settings a browser kept and leaves every stored value as it was", async () => {
  expect(await readPaneSettings()).toMatchObject({ sendBehavior: "steer", chatDisplay: "full" });
  expect(everything()).toEqual(KEPT);
});

test("saving a setting rewrites only the settings, keeping fields it does not know", async () => {
  await savePaneSettings({ vimKeybindings: true });
  const { [APP_SETTINGS_KEY]: settings, ...rest } = everything();
  expect(JSON.parse(settings ?? "null")).toMatchObject({
    theme: "auto",
    alwaysExpandReasoning: true,
    syntaxTheme: "one",
    vimKeybindings: true,
  });
  const { [APP_SETTINGS_KEY]: _, ...others } = KEPT;
  expect(rest).toEqual(others);
});

test("a read or save fails with the browser's own error", async () => {
  const full = new DOMException("The quota has been exceeded.", "QuotaExceededError");
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw full;
  });
  await expect(savePaneSettings({ vimKeybindings: true })).rejects.toBe(full);
  vi.restoreAllMocks();

  const denied = new DOMException("The operation is insecure.", "SecurityError");
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw denied;
  });
  await expect(readPaneSettings()).rejects.toBe(denied);
});

test("a suspended tab cannot restore its old draft into the next person's store", async () => {
  vi.resetModules();
  const prior = await import("@stoa/agent-core/draft-owner");
  const stale = await import("@stoa/agent-core/drafts");
  const key = "agent:stoa:shared:shared";
  stale.editDraftText(key, "private message");
  localStorage.setItem(prior.DRAFT_OWNER, crypto.randomUUID());
  localStorage.removeItem("stoa-drafts");
  expect(prior.currentDraftOwner()).toBe(false);
  stale.flushDrafts();
  vi.resetModules();
  const next = await import("@stoa/agent-core/drafts");
  expect(next.draftInput(key)).toBeUndefined();
  const owner = await import("@stoa/agent-core/draft-owner");
  expect(owner.currentDraftOwner()).toBe(true);
  expect(owner.draftStoreName("stoa-attachment-bytes")).not.toBe(
    prior.draftStoreName("stoa-attachment-bytes"),
  );
  localStorage.clear();
});
