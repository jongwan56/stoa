// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { expect, test, vi } from "vitest";
import { TabRetentionContext, tabRetention } from "./app-context";

test("an in-flight Pane keeps its Tab leased until the operation settles", () => {
  const report = vi.fn();
  const busy = signal(false);
  function PendingPane() {
    tabRetention("pane", busy);
    return null;
  }
  const element = document.createElement("div");
  document.body.append(element);
  const unmount = mount(
    <TabRetentionContext.Provider value={report}>
      {() => <PendingPane />}
    </TabRetentionContext.Provider>,
    element,
  );

  busy.set(true);
  expect(report).toHaveBeenLastCalledWith("pane", true);
  busy.set(false);
  expect(report).toHaveBeenLastCalledWith("pane", false);
  busy.set(true);
  expect(report).toHaveBeenLastCalledWith("pane", true);
  unmount();
  expect(report).toHaveBeenLastCalledWith("pane", false);
  element.remove();
});
