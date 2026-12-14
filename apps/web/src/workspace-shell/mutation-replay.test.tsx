// @vitest-environment jsdom

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../api";
import type { MutationRequest } from "../generated/v3-mutation.schema";
import { hostBecameReady } from "../host-operations";
import {
  deferMutation,
  MUTATION_OUTBOX_KEY,
  pendingMutations,
  rememberMutation,
} from "../mutation-outbox";
import { act } from "../test-support/act";
import {
  agentPane,
  connectControl,
  controlSocket,
  FakeSocket,
  find,
  fixtureSnapshot,
  fixtureTab,
  fixtureWorkspace,
  mountApp,
  P1,
  settle,
  stubBrowser,
  stubServer,
  T1,
  until,
  W1,
} from "./test-harness";

// Lightweight surface stand-in: jsdom does not host the Agent stream.
vi.mock("../components/agent-surface", () => ({
  AgentSurface: () => document.createElement("div"),
}));

/** A rename made offline that is still waiting in the outbox. */
function unsent(suffix: string): MutationRequest {
  return {
    clientId: "00000000-0000-7000-8000-00000000c11e",
    mutationId: `00000000-0000-7000-8000-0000000000${suffix}`,
    command: { type: "tabRename", tabId: T1, name: `Renamed ${suffix}` },
  };
}
const deliveries = () => vi.mocked(api.mutate).mock.calls.map(([request]) => request.mutationId);
/** Only intervals are fake, so the replay cadence advances while everything else runs. */
async function elapse(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
  await settle();
}

let unmount = async () => {};
beforeEach(async () => {
  vi.clearAllMocks();
  stubBrowser();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  window.history.replaceState(null, "", "/");
  const tab = fixtureTab(T1, W1, [agentPane(P1)], "Tab 1");
  stubServer({
    snapshot: fixtureSnapshot([fixtureWorkspace(W1, "Workspace", [tab])], [tab]),
  });
});
afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount() {
  ({ unmount } = await mountApp());
  await until(() => document.querySelector(`[data-pane-id="${P1}"]`) !== null);
}

test("the outbox replays when the shell comes online and waits for an event, not a clock", async () => {
  const first = unsent("a1");
  rememberMutation(first);
  await mount();
  await elapse(10_000);
  expect(api.mutate).not.toHaveBeenCalled();

  vi.mocked(api.mutate).mockRejectedValueOnce(new Error("Server를 잠시 쓸 수 없습니다."));
  const control = await connectControl();
  await until(() => deliveries().length === 1);
  expect(deliveries()).toEqual([first.mutationId]);
  expect(find('[data-slot="mutation-error"]').textContent).toContain(
    "Server를 잠시 쓸 수 없습니다.",
  );
  expect(pendingMutations()).toHaveLength(1);

  // Nothing goes on a clock; the next time the connection comes online it does.
  await elapse(600_000);
  expect(deliveries()).toHaveLength(1);
  await act(async () => control.close());
  await until(() => controlSocket() !== control);
  await connectControl();
  await until(() => pendingMutations().length === 0);
  expect(deliveries()).toEqual([first.mutationId, first.mutationId]);
});

test("a Host whose keys become ready takes the outbox that waited for them", async () => {
  const waiting = unsent("e5");
  rememberMutation(waiting);
  await mount();
  vi.mocked(api.mutate).mockRejectedValueOnce(new Error("Host 키를 확인하는 중입니다."));
  await connectControl();
  await until(() => deliveries().length === 1);
  expect(pendingMutations()).toHaveLength(1);
  await act(async () => hostBecameReady("d1"));
  await until(() => pendingMutations().length === 0);
  expect(deliveries()).toEqual([waiting.mutationId, waiting.mutationId]);
});

test("an online window takes over a hold another window recorded and then closed", async () => {
  await mount();
  await connectControl();
  const held = unsent("f6");
  rememberMutation(held);
  // Timeouts run on the real clock here, so the hold is short.
  deferMutation(held.mutationId, Date.now() + 300);
  await act(async () =>
    window.dispatchEvent(new StorageEvent("storage", { key: MUTATION_OUTBOX_KEY })),
  );
  expect(deliveries()).toHaveLength(0);
  await until(() => pendingMutations().length === 0);
  expect(deliveries()).toEqual([held.mutationId]);
});

test("replay pauses while the control connection is down and resumes when it returns", async () => {
  await mount();
  const control = await connectControl();
  const waiting = unsent("c3");
  rememberMutation(waiting);
  await act(async () => control.close());
  await elapse(30_000);
  expect(api.mutate).not.toHaveBeenCalled();

  await until(() => controlSocket() !== control);
  expect(
    FakeSocket.instances.filter((socket) => new URL(String(socket.url)).pathname === "/ws/client"),
  ).toHaveLength(2);
  await connectControl();
  await until(() => deliveries().length === 1);
  expect(deliveries()).toEqual([waiting.mutationId]);
});

test("the shell stops replaying once it unmounts", async () => {
  await mount();
  await connectControl();
  await unmount();
  unmount = async () => {};
  rememberMutation(unsent("d4"));
  await elapse(30_000);
  expect(api.mutate).not.toHaveBeenCalled();
});
