// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installDesktopInteractionPolicy } from "../desktop-interactions";
import type { HostAgent } from "../generated/v3-http-api.schema";
import { HostAgentsContext, hostAgentsState } from "../host-agents";
import { PaneCreateContextMenu } from "./pane-split-menu";

const agent = (id: string, label: string, state: Partial<HostAgent> = {}): HostAgent => ({
  id,
  label,
  enabled: true,
  available: true,
  custom: false,
  ...state,
});
/** A Host with Codex and Claude installed, Grok turned off and Copilot not installed. */
const hosts = hostAgentsState({
  host: {
    agents: [
      agent("claude", "Claude"),
      agent("codex", "Codex"),
      agent("copilot", "Copilot", { available: false }),
      agent("grok", "Grok", { enabled: false, custom: true }),
    ],
    titles: { enabled: false, agent: "codex", effort: "low" },
  },
  bare: {
    agents: [agent("codex", "Codex", { available: false })],
    titles: { enabled: false, agent: "codex", effort: "low" },
  },
});

function render(
  select: () => void,
  daemonId: () => string = () => "host",
  split = () => {},
  nativeBrowser = false,
) {
  unmount = mount(
    <HostAgentsContext.Provider value={() => hosts}>
      <PaneCreateContextMenu daemonId={daemonId} onSelect={select} nativeBrowser={nativeBrowser}>
        {(trigger) => (
          <button type="button" {...trigger} onClick={split}>
            분할
          </button>
        )}
      </PaneCreateContextMenu>
    </HostAgentsContext.Provider>,
    container,
  );
}

function menuText() {
  return document.querySelector('[data-slot="dropdown-menu-content"][data-open]')?.textContent;
}

let container: HTMLDivElement;
let unmount: (() => void) | undefined;
let uninstallDesktopPolicy: (() => void) | undefined;
const frame = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  document.documentElement.dataset.client = "desktop";
  uninstallDesktopPolicy = installDesktopInteractionPolicy();
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  uninstallDesktopPolicy?.();
  uninstallDesktopPolicy = undefined;
  delete document.documentElement.dataset.client;
  container.remove();
  document.body.innerHTML = "";
});

async function openMenu() {
  const trigger = container.querySelector("button");
  if (!trigger) throw new Error("Missing trigger");
  trigger.dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
  );
  await frame();
}

test("keeps a normal click on the split action and offers alternate Pane targets on context click", async () => {
  const split = vi.fn();
  const select = vi.fn();
  render(select, () => "host", split, true);
  container.querySelector("button")?.click();
  expect(split).toHaveBeenCalledOnce();
  expect(select).not.toHaveBeenCalled();

  await openMenu();
  expect(menuText()).toContain("터미널");
  expect(menuText()).toContain("Git");
  expect(menuText()).toContain("브라우저");
  expect(menuText()).not.toContain("웹 미리보기");
  expect(menuText()).not.toContain("화면");
  // Only the Agents the Host can start, first in its order; the rest wait under "다른 에이전트".
  expect(menuText()).toContain("에이전트 · Claude");
  expect(menuText()).toContain("다른 에이전트");
  expect(menuText()).not.toContain("Copilot");
  expect(menuText()).not.toContain("Grok");

  const git = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (item) => item.textContent === "Git",
  );
  git?.click();
  expect(select).toHaveBeenCalledWith("git");
});

test("promotes the last selected Agent to the default Agent action", async () => {
  window.localStorage.setItem("stoa.pane.recent-agent", "codex");
  const select = vi.fn();
  render(select);
  await openMenu();
  const recent = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
    item.textContent?.includes("에이전트 · Codex"),
  );
  recent?.click();
  expect(select).toHaveBeenCalledWith("agent:codex");
});

test("a Host without startable Agents, or one that has not reported, offers none", async () => {
  // The last Agent chosen elsewhere is not offered on a Host that cannot start it.
  window.localStorage.setItem("stoa.pane.recent-agent", "codex");
  const daemonId = signal("bare");
  render(vi.fn(), daemonId);
  await openMenu();
  expect(menuText()).toContain("사용할 수 있는 에이전트 없음");
  expect(menuText()).not.toContain("에이전트 · Codex");
  expect(menuText()).not.toContain("다른 에이전트");

  daemonId.set("unreported");
  expect(menuText()).toContain("에이전트 목록을 받는 중");
});
