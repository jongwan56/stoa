// @vitest-environment jsdom
import { type Child, mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { HostAgentInventory } from "../generated/v3-http-api.schema";
import { commandArguments, HostAgentsSettings } from "./host-agents-settings";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Runs `fn`, then lets the promises it started settle. */
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
};
/** Mounts `view` in the container in place of what was there. */
function show(view: Child) {
  unmount?.();
  unmount = mount(view, container);
}

let unmount: (() => void) | undefined;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(async () => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
});

const inventory: HostAgentInventory = {
  agents: [
    { id: "claude", label: "Claude", enabled: true, available: true, custom: false },
    { id: "codex", label: "Codex", enabled: false, available: true, custom: false },
    { id: "copilot", label: "Copilot", enabled: true, available: false, custom: false },
    {
      id: "my-agent",
      label: "My Agent",
      enabled: true,
      available: true,
      custom: true,
      command: ["/opt/My Agent/bin/agent", "--acp"],
    },
  ],
  titles: { enabled: false, agent: "codex", effort: "low" },
};

async function render(
  change: (hostId: string, action: unknown) => Promise<unknown>,
  {
    online = true,
    reported = inventory,
  }: { online?: boolean; reported?: HostAgentInventory | null } = {},
) {
  await act(async () =>
    show(
      <HostAgentsSettings
        hostId="host"
        online={online}
        inventory={() => reported ?? undefined}
        change={change as typeof import("../api").api.hostAgents}
      />,
    ),
  );
}

const switchFor = (label: string) =>
  document.querySelector<HTMLElement>(`[role="switch"][aria-label="${label} 사용"]`);
const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent?.trim() === text || candidate.ariaLabel === text,
  );
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

test("a command line splits on spaces, keeps quoted spaces and leaves backslashes alone", () => {
  expect(commandArguments("  my-agent  --acp ")).toEqual(["my-agent", "--acp"]);
  expect(commandArguments('"C:\\Program Files\\Agent\\agent.exe" acp')).toEqual([
    "C:\\Program Files\\Agent\\agent.exe",
    "acp",
  ]);
  expect(commandArguments("env 'MODE=a b' agent \"\"")).toEqual(["env", "MODE=a b", "agent", ""]);
  expect(commandArguments("   ")).toEqual([]);
  expect(() => commandArguments('agent "--acp')).toThrow("따옴표");
});

test("installed agents turn on and off; others show they were not found", async () => {
  const change = vi.fn(async () => inventory);
  await render(change);
  const agents = container.querySelector('[aria-label="에이전트 목록"]');
  expect(agents?.textContent).toContain("Claude");
  expect(agents?.textContent).toContain("Codex");
  // A user-defined agent shows the command it runs, quoting a path with spaces.
  expect(agents?.textContent).toContain('"/opt/My Agent/bin/agent" --acp');
  const copilot = [...(agents?.querySelectorAll("li") ?? [])].find((row) =>
    row.textContent?.includes("Copilot"),
  );
  expect(copilot?.textContent).toContain("설치 안 됨");
  expect(switchFor("Copilot")).toBeNull();

  expect(switchFor("Claude")?.getAttribute("aria-checked")).toBe("true");
  expect(switchFor("Codex")?.getAttribute("aria-checked")).toBe("false");
  await act(async () => switchFor("Codex")?.click());
  expect(change).toHaveBeenLastCalledWith("host", {
    type: "setEnabled",
    id: "codex",
    enabled: true,
  });
  await act(async () => button("다시 확인")?.click());
  expect(change).toHaveBeenLastCalledWith("host", { type: "refresh" });
  // Only user-defined agents can be removed.
  expect(button("Claude 삭제")).toBeUndefined();
});

test("an unknown ACP agent is added by name and command, and removed after confirming", async () => {
  const change = vi.fn(async () => inventory);
  await render(change);
  expect(container.querySelector("form")).toBeNull();
  await act(() => button("ACP 에이전트 추가")?.click());
  const [name, command] = [...container.querySelectorAll<HTMLInputElement>("form input")];
  if (!name || !command) throw new Error("expected name and command inputs");
  await act(async () => {
    type(name, "Local Agent");
    type(command, '"/opt/Local Agent/run" --stdio');
  });
  await act(async () => button("추가")?.click());
  expect(change).toHaveBeenLastCalledWith("host", {
    type: "addCustom",
    label: "Local Agent",
    command: ["/opt/Local Agent/run", "--stdio"],
  });
  expect(name?.value).toBe("");
  expect(command?.value).toBe("");

  await act(async () => button("My Agent 삭제")?.click());
  expect(change).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain("My Agent 에이전트를 삭제할까요?");
  await act(async () => button("삭제")?.click());
  expect(change).toHaveBeenLastCalledWith("host", { type: "remove", id: "my-agent" });
});

test("offline Hosts cannot change agents, and failures and PATH problems stay visible", async () => {
  const change = vi.fn(async () => {
    throw new Error("Host가 오프라인입니다.");
  });
  await render(change, { online: false });
  expect(switchFor("Claude")?.hasAttribute("data-disabled")).toBe(true);
  expect(button("다시 확인")?.disabled).toBe(true);
  await act(() => button("ACP 에이전트 추가")?.click());
  expect(button("추가")?.disabled).toBe(true);
  expect(container.textContent).toContain("Host가 온라인일 때");

  await render(change, { reported: { ...inventory, searchPathError: "zsh exited with 1" } });
  expect(container.textContent).toContain("로그인 셸의 PATH를 읽지 못해");
  expect(container.textContent).toContain("zsh exited with 1");
  await act(async () => button("다시 확인")?.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("오프라인");

  await render(change, { reported: null });
  expect(container.textContent).toContain("아직 에이전트 목록을 보내지 않았습니다");
});

test("a CLI update needs confirmation and names the exact installation checked", async () => {
  const cli = {
    installed: "1.2.3",
    latest: "1.3.0",
    path: "/opt/bin/codex",
    updater: "Homebrew",
    outdated: true,
  };
  const agents = inventory.agents.map((agent) =>
    agent.id === "codex" ? { ...agent, cli } : agent,
  );
  const change = vi.fn(async () => ({
    ...inventory,
    agents: agents.map((agent) =>
      agent.id === "codex"
        ? { ...agent, cli: { ...cli, installed: "1.3.1", latest: "1.3.1", outdated: false } }
        : agent,
    ),
  }));
  await render(change, { reported: { ...inventory, agents } });
  expect(container.textContent).toContain(cli.path);
  await act(() => button("Codex 업데이트")?.click());
  expect(change).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Homebrew");
  await act(() => button("업데이트 시작")?.click());
  expect(change).toHaveBeenCalledWith("host", { type: "updateCli", id: "codex", expected: cli });
  expect(container.textContent).toContain("Codex 1.3.1 업데이트 완료");
});

test("a version check distinguishes an unsupported installation from a missing CLI", async () => {
  const agy = {
    id: "antigravity",
    label: "Antigravity",
    available: false,
    enabled: true,
    custom: false,
  };
  const initial = { ...inventory, agents: [agy] };
  const reported = signal<HostAgentInventory>(initial);
  await act(() => show(<HostAgentsSettings hostId="host" online inventory={reported} />));
  expect(container.textContent).toContain("설치 안 됨");
  await act(() =>
    reported.set({
      ...inventory,
      agents: [
        {
          ...agy,
          cli: {
            path: "/bin/agy",
            installed: "1.5.3",
            latest: "1.5.30",
            outdated: true,
            updater: "CLI",
          },
        },
      ],
    }),
  );
  expect(container.textContent).toContain("1.5.3");
  expect(container.textContent).not.toContain("설치 안 됨");
  await act(() => reported.set(initial));
  expect(container.textContent).toContain("설치 안 됨");
});
