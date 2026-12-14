// @vitest-environment jsdom

import type { StoaDaemonClient } from "@stoa/agent-core/client";
import { livePaneModels, type PaneModel } from "@stoa/agent-core/pane-model";
import type { Accessor } from "@stoa/view";
import { expect, test, vi } from "vitest";
import { tabRetention } from "@/ui/app-context";
import { surfaceActive } from "@/ui/surface";
import { clientFixture, FIXTURE_PANE, mountView, paneModel, rows, texts } from "./test-kit";

function Probe(props: Accessor<{ paneId: string; busy: boolean }>) {
  const active = surfaceActive();
  tabRetention(props().paneId, () => props().busy);
  return <p>{() => `${props().paneId}:${active() ? "shown" : "hidden"}`}</p>;
}

test("a view reads the Pane's activity and reports its work, and is gone after unmount", () => {
  const view = mountView(Probe, { paneId: "pane-1", busy: true }, { active: false });
  expect(texts(view.container, "p")).toEqual(["pane-1:hidden"]);
  expect(view.busy.get("pane-1")).toBe(true);

  view.active.set(true);
  view.props.set({ paneId: "pane-1", busy: false });
  expect(texts(view.container, "p")).toEqual(["pane-1:shown"]);
  expect(view.busy.get("pane-1")).toBe(false);

  view.unmount();
  expect(document.body.contains(view.container)).toBe(false);
});

test("row builders read their id as text and give a call its id as call id", () => {
  expect(rows.answer("done")).toMatchObject({ kind: "assistant_message", text: "done" });
  const call = rows.tool("read", { status: "running", turnId: "turn" });
  expect(call).toMatchObject({ id: "read", turnId: "turn" });
  expect(call.payload.data).toMatchObject({ callId: "read", status: "running", name: "shell" });
});

function Title(props: Accessor<{ model: PaneModel }>) {
  const conversation = () => props().model.conversation(FIXTURE_PANE);
  return (
    <p>
      {() => `${props().model.agent(FIXTURE_PANE)?.title}: ${conversation().tail().length} rows`}
    </p>
  );
}

let previous: PaneModel | undefined;

test("a view reads a connected Pane's model and redraws as the Pane changes", async () => {
  const refreshAgent = vi.fn<StoaDaemonClient["refreshAgent"]>();
  const model = paneModel({ agent: { title: "Fix login" }, rows: [rows.answer("done")] });
  previous = model;
  const view = mountView(Title, { model });
  expect(texts(view.container, "p")).toEqual(["Fix login: 1 rows"]);
  model.putAgent(FIXTURE_PANE, (agent) => agent && { ...agent, title: "Fixed" });
  expect(texts(view.container, "p")).toEqual(["Fixed: 1 rows"]);

  const client = clientFixture({ refreshAgent });
  await client.refreshAgent(FIXTURE_PANE);
  expect(refreshAgent).toHaveBeenCalledWith(FIXTURE_PANE);
  expect(() => client.archiveAgent(FIXTURE_PANE)).toThrow("archiveAgent");
});

test("the model of an earlier test is gone", () => {
  expect([...livePaneModels()]).not.toContain(previous);
});
