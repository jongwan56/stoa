// @vitest-environment jsdom
// The native browser view sits above the page, so it is told the corners the Pane would clip.

import { root } from "@stoa/view";
import { afterEach, expect, test, vi } from "vitest";
import type { NativeBrowserAction } from "./native-bridge";

const command = vi.hoisted(() => vi.fn(async (_paneId: string, _action: unknown) => ({})));
vi.mock("./native-bridge", () => ({ browserPaneCommand: command }));

const { nativeBrowserPane } = await import("./native-browser-pane");

afterEach(() => {
  document.body.replaceChildren();
  command.mockClear();
});

function box(element: HTMLElement, left: number, top: number, right: number, bottom: number) {
  element.getBoundingClientRect = () =>
    DOMRect.fromRect({ x: left, y: top, width: right - left, height: bottom - top });
}

test("the view takes the rounded corners of the Pane that clips it", async () => {
  const pane = document.createElement("div");
  pane.style.cssText =
    "overflow-x: hidden; overflow-y: hidden; border-width: 0px; border-top-left-radius: 12px; border-top-right-radius: 12px; border-bottom-right-radius: 12px; border-bottom-left-radius: 12px";
  box(pane, 100, 50, 500, 450);
  // A rounded ancestor that does not clip leaves the view's corners alone.
  const body = document.createElement("div");
  body.style.cssText = "border-width: 0px; border-bottom-left-radius: 30px";
  box(body, 100, 90, 500, 450);
  const viewport = document.createElement("div");
  box(viewport, 100, 90, 500, 450);
  body.append(viewport);
  pane.append(body);
  document.body.append(pane);

  await root(async () => {
    const browser = nativeBrowserPane(
      "pane",
      () => true,
      () => true,
      () => {},
      () => {},
    );
    browser.anchor.set(viewport);
    await browser.navigate("https://example.com/");
  });

  const layout = command.mock.calls
    .map(([, action]) => action as NativeBrowserAction)
    .findLast((action) => action.type === "layout");
  expect(layout).toEqual({
    type: "layout",
    bounds: { x: 100, y: 90, width: 400, height: 360, radii: [0, 0, 12, 12] },
  });
});
