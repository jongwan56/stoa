import {
  APP_SETTINGS_KEY,
  readPaneSettings,
  savePaneSettings,
} from "@stoa/agent-core/pane-settings";
import { describe, expect, test } from "vitest";

function preferences(initial: Record<string, unknown> = {}) {
  const entries = new Map(
    Object.entries(initial).map(([key, value]) => [key, JSON.stringify(value)]),
  );
  const storage = {
    getItem: async (key: string) => entries.get(key) ?? null,
    async setItem(key: string, value: string) {
      entries.set(key, value);
    },
  };
  return {
    storage,
    stored: (key = APP_SETTINGS_KEY) => JSON.parse(entries.get(key) ?? "null") as unknown,
  };
}

describe("Pane settings", () => {
  test("opens a fresh browser with the current defaults", async () => {
    const { storage } = preferences();
    const settings = await readPaneSettings(storage);
    expect(settings).toMatchObject({ sendBehavior: "steer", chatDisplay: "collapseTurns" });
  });

  test("keeps a user's interrupt choice", async () => {
    const { storage } = preferences();
    await savePaneSettings({ sendBehavior: "interrupt" }, storage);
    expect((await readPaneSettings(storage)).sendBehavior).toBe("interrupt");
  });

  test("keeps both changes when separate controls save at the same time", async () => {
    const { storage, stored } = preferences({ [APP_SETTINGS_KEY]: { futureOption: 1 } });
    await Promise.all([
      savePaneSettings({ vimKeybindings: true }, storage),
      savePaneSettings(() => ({ chatDisplay: "collapseTurns" }), storage),
    ]);
    expect(stored()).toMatchObject({
      vimKeybindings: true,
      chatDisplay: "collapseTurns",
      futureOption: 1,
    });
  });

  test("loads saved width and file associations", async () => {
    const { storage } = preferences({
      [APP_SETTINGS_KEY]: {
        chatDisplay: "collapseTurns",
        contentMaxWidth: "550",
        filePanelAssociations: { "ext:md": "builtin:markdown" },
      },
    });
    expect(await readPaneSettings(storage)).toMatchObject({
      chatDisplay: "collapseTurns",
      contentMaxWidth: 600,
      filePanelAssociations: { "ext:md": "builtin:markdown" },
    });
  });
});
