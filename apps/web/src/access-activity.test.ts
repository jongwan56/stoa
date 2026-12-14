// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import {
  clearUserInput,
  noteUserInput,
  recentlyUsedWindow,
  reportAgentRequest,
  startAccessActivity,
} from "./access-activity";
import { api } from "./api";

afterEach(() => {
  clearUserInput();
  vi.restoreAllMocks();
});

test("an Agent request names its Pane only while a devices-mode shell reports activity", () => {
  const activity = vi.spyOn(api, "accessActivity").mockResolvedValue(undefined);
  reportAgentRequest("pane-1");
  expect(activity).not.toHaveBeenCalled();
  const stop = startAccessActivity();
  reportAgentRequest("pane-1");
  expect(activity).toHaveBeenLastCalledWith({ paneId: "pane-1" });
  stop();
  reportAgentRequest("pane-2");
  expect(activity).toHaveBeenCalledTimes(1);
});

test("leaving or hiding the window clears recent human input so returning does not auto-read", () => {
  const stop = startAccessActivity();
  try {
    noteUserInput();
    expect(recentlyUsedWindow()).toBe(true);

    window.dispatchEvent(new Event("blur"));
    expect(recentlyUsedWindow()).toBe(false);

    noteUserInput();
    expect(recentlyUsedWindow()).toBe(true);

    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(recentlyUsedWindow()).toBe(false);
    hidden.mockRestore();
  } finally {
    stop();
  }
});
