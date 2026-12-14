// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const native = vi.hoisted(() => ({ platform: "macos" }));

vi.mock("../native-bridge", () => ({
  nativeEnvironment: vi.fn(async () => ({
    platform: native.platform,
    capabilities: ["windowV1"],
  })),
}));

import { NativeWindowControls } from "./native-window-controls";

let container: HTMLDivElement;
let unmount: (() => void) | undefined;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  native.platform = "macos";
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  container.remove();
});

test("gives the macOS app a drag strip past the traffic lights", async () => {
  unmount = mount(<NativeWindowControls />, container);
  await settle();

  const strip = container.querySelector(".native-window-drag-strip");
  expect(strip?.getAttribute("data-tauri-drag-region")).toBe("true");
});

test("leaves Windows caption controls and dragging to the shell", async () => {
  native.platform = "windows";
  unmount = mount(<NativeWindowControls />, container);
  await settle();

  expect(container.querySelector(".native-window-drag-strip")).toBeNull();
});
