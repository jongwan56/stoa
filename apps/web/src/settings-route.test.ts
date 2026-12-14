import { expect, test } from "vitest";
import { hostSettingsPath, parentSettingsPath, settingsRouteFromPath } from "./settings-route";

test("parses settings sections and encoded Host ids", () => {
  expect(settingsRouteFromPath("/settings")).toEqual({ section: "index" });
  expect(settingsRouteFromPath("/settings/device/")).toEqual({ section: "device" });
  expect(settingsRouteFromPath("/settings/display")).toEqual({ section: "display" });
  expect(settingsRouteFromPath("/settings/conversation")).toBeNull();
  expect(settingsRouteFromPath("/settings/hosts")).toBeNull();
  expect(settingsRouteFromPath("/settings/about")).toEqual({ section: "about" });
  expect(settingsRouteFromPath("/settings/shortcuts")).toEqual({ section: "shortcuts" });
  expect(settingsRouteFromPath("/settings/hosts/Mac%20Studio")).toEqual({
    section: "host",
    hostId: "Mac Studio",
  });
  expect(settingsRouteFromPath("/settings/unknown")).toBeNull();
});

test("builds Host paths and hierarchical parents", () => {
  expect(hostSettingsPath("Host / 1")).toBe("/settings/hosts/Host%20%2F%201");
  expect(parentSettingsPath({ section: "host", hostId: "host" })).toBe("/settings");
  expect(parentSettingsPath({ section: "device" })).toBe("/settings");
  expect(parentSettingsPath({ section: "display" })).toBe("/settings");
  expect(parentSettingsPath({ section: "about" })).toBe("/settings");
  expect(parentSettingsPath({ section: "shortcuts" })).toBe("/settings/about");
  expect(parentSettingsPath({ section: "index" })).toBeNull();
});
