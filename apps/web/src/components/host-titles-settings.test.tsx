// @vitest-environment jsdom
import { type Child, mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { conversationAgents } from "../conversation";
import type { HostAgentInventory } from "../generated/v3-http-api.schema";
import { HostTitlesSettings } from "./host-titles-settings";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
};

/** The agent controls measure their toolbar; jsdom has no layout. */
class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let unmount: (() => void) | undefined;
let container: HTMLDivElement;

const claude = {
  provider: "claude",
  status: "ready" as const,
  enabled: true,
  label: "Claude",
  models: [{ provider: "claude", id: "haiku", label: "Haiku", isDefault: true }],
};

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
  // A first visit: nothing read yet.
  conversationAgents("host").set({ status: "idle" });
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const agents: HostAgentInventory["agents"] = [
  { id: "claude", label: "Claude", enabled: true, available: true, custom: false },
];

async function render(
  titles: HostAgentInventory["titles"],
  hostHas = [claude],
  load = async (hostId: string) =>
    conversationAgents(hostId).set({ status: "ready", entries: hostHas }),
) {
  const inventory = signal<HostAgentInventory>({ agents, titles });
  const change = vi.fn(async (_hostId: string, action: { type: string; titles?: unknown }) => {
    if (action.type === "setTitles")
      inventory.set({ agents, titles: action.titles as HostAgentInventory["titles"] });
    return inventory.peek();
  });
  await act(() => {
    unmount = mount(
      (): Child => (
        <HostTitlesSettings
          hostId="host"
          online
          inventory={inventory}
          change={change}
          loadAgents={load}
        />
      ),
      container,
    );
  });
  return change;
}

const toggle = () => container.querySelector<HTMLButtonElement>("#host-titles-toggle-host");

test("turning titles on on a first visit names an agent the Host has", async () => {
  // A new Host's setting names Codex, which this Host does not have.
  const change = await render({ enabled: false, agent: "codex", effort: "low" });
  expect(container.querySelector('[data-testid="host-titles-agent"]')).toBeNull();
  await act(() => toggle()?.click());
  expect(change).toHaveBeenCalledWith("host", {
    type: "setTitles",
    titles: { enabled: true, agent: "claude", model: undefined, effort: "low" },
  });
  expect(container.querySelector('[data-testid="host-titles-agent"]')).not.toBeNull();
  await act(() => toggle()?.click());
  expect(change).toHaveBeenLastCalledWith("host", {
    type: "setTitles",
    titles: { enabled: false, agent: "claude", effort: "low" },
  });
});

test("titles turn off when the Host has no agent left, and say what is missing", async () => {
  const change = await render({ enabled: true, agent: "codex", effort: "low" }, []);
  expect(container.textContent).toContain("Codex나 Claude Code가 없습니다");
  await act(() => toggle()?.click());
  expect(change).toHaveBeenCalledWith("host", {
    type: "setTitles",
    titles: { enabled: false, agent: "codex", effort: "low" },
  });
});

test("an agent list that could not be read says so and can be read again", async () => {
  let fail = true;
  await render({ enabled: false, agent: "claude", effort: "low" }, [claude], async (hostId) =>
    conversationAgents(hostId).set(
      fail ? { status: "failed", error: "시간 초과" } : { status: "ready", entries: [claude] },
    ),
  );
  const alert = container.querySelector('[data-testid="host-titles-list-error"]');
  expect(alert?.textContent).toContain("시간 초과");
  expect(toggle()?.getAttribute("aria-disabled")).toBe("true");
  fail = false;
  await act(() =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent?.trim() === "다시 읽기")
      ?.click(),
  );
  expect(container.querySelector('[data-testid="host-titles-list-error"]')).toBeNull();
  expect(toggle()?.getAttribute("aria-disabled")).toBeNull();
});
