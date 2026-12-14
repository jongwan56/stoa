// @vitest-environment jsdom
import { createCallDisclosure } from "@stoa/agent-core/call-disclosure";
import { type Accessor, type Child, computed } from "@stoa/view";
import { expect, test } from "vitest";
import { mountView } from "../test-kit";
import { CallDisclosures, callDisclosure } from "./expansion";

/** A row that shows whether its call is open and toggles it when pressed. */
function Row(props: { id: string }): Child {
  const calls = callDisclosure();
  const open = computed(() => calls().isOpen(props.id, false));
  return (
    <button type="button" onClick={() => calls().setOpen(props.id, !open.peek(), true)}>
      {() => `${props.id}:${open() ? "open" : "closed"}`}
    </button>
  );
}

/** A conversation that gives each agent a disclosure of its own and reports its open runs. */
function Conversation(props: Accessor<{ agentId: string }>): Child {
  const calls = computed(() => {
    props().agentId;
    return createCallDisclosure();
  });
  return (
    <CallDisclosures.Provider value={calls}>
      <output>{() => (calls().openRuns().has("build") ? "run open" : "run closed")}</output>
      <Row id="build" />
      <button type="button" data-run onClick={() => calls.peek().setRunOpen("build", true)}>
        open run
      </button>
    </CallDisclosures.Provider>
  );
}

test("rows follow the conversation's disclosure, which another agent starts afresh", () => {
  const view = mountView(Conversation, { agentId: "a" });
  const row = view.container.querySelector("button") as HTMLButtonElement;
  const output = () => view.container.querySelector("output")?.textContent;
  expect(row.textContent).toBe("build:closed");

  row.click();
  expect(row.textContent).toBe("build:open");
  // A lone call takes its run along without changing which runs show open.
  expect(output()).toBe("run closed");
  view.container.querySelector<HTMLButtonElement>("[data-run]")?.click();
  expect(output()).toBe("run open");

  // The row stays and reads the new agent's disclosure, where every call is closed.
  view.props.set({ agentId: "b" });
  expect(view.container.querySelector("button")).toBe(row);
  expect(row.textContent).toBe("build:closed");
  expect(output()).toBe("run closed");
});
