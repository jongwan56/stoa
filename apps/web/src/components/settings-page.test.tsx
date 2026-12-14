// @vitest-environment jsdom
import { paneShortcuts } from "@stoa/agent-core/pane-shortcuts";
import { writeKeys } from "@stoa/agent-core/shortcut-labels";
import { mount, signal } from "@stoa/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AccessDevice } from "../api";
import { APP_SHORTCUTS, shortcutLabel } from "../app-shortcuts";
import type { DaemonProjection } from "../generated/v3-server-message.schema";
import { hostAgentsState } from "../host-agents";
import type { SettingsRoute } from "../settings-route";
import { SettingsPage } from "./settings-page";

const host: DaemonProjection = {
  id: "host-1",
  name: "Studio Mac",
  revision: 3,
  status: "online",
};
const settings = {
  revision: 0,
  theme: "system",
  terminalTheme: "app",
  terminalFontFamily: "monospace",
  terminalFontSize: 14,
  webLinks: "pane",
} as const;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
  delete document.documentElement.dataset.client;
  delete document.documentElement.dataset.nativePlatform;
});

/** Shows the wide layout, where the navigation sits beside the page. */
function wideScreen() {
  const wide = { matches: true };
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(width >= 768px)" && wide.matches,
    addEventListener: (_: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
  }));
  /** Narrows or widens the screen across the navigation's width. */
  return (matches: boolean) => {
    wide.matches = matches;
    for (const listener of listeners) listener();
  };
}
afterEach(() => vi.unstubAllGlobals());

const device = (kind: AccessDevice["kind"]): AccessDevice => ({
  id: "device-1",
  name: "Browser",
  kind,
  createdAt: "2026-01-01T00:00:00Z",
  lastActiveAt: "2026-01-01T00:00:00Z",
  current: true,
  own: true,
  agentNotificationDefault: { mode: "all", revision: 0 },
});

const destinations = [
  { route: { section: "index" }, label: "나와 이 기기" },
  { route: { section: "device" }, label: "나와 이 기기", temporary: true },
  { route: { section: "display" }, label: "화면과 입력" },
  // The navigation names a Host's status beside its name, which its dot only colors.
  { route: { section: "host", hostId: host.id }, label: `${host.name}온라인`, heading: host.name },
  { route: { section: "about" }, label: "정보" },
  { route: { section: "shortcuts" }, label: "정보", heading: "단축키" },
] satisfies {
  route: SettingsRoute;
  label: string;
  heading?: string;
  temporary?: boolean;
}[];

test.each(destinations)(
  "$route.section (temporary=$temporary) shares its navigation label and has distinct row headings",
  async ({ route, label, heading, temporary }) => {
    wideScreen();
    const container = document.createElement("div");
    document.body.append(container);
    unmount = mount(
      <SettingsPage
        route={route}
        settings={settings}
        hosts={[host]}
        versions={null}
        device={device(temporary ? "temporary" : "device")}
        hostAgents={hostAgentsState({
          [host.id]: {
            agents: [],
            titles: { enabled: false, agent: "codex", effort: "low" },
          },
        })}
        onLogout={async () => undefined}
        onSave={async () => undefined}
        onUpdateHost={async () => undefined}
        onNavigate={() => undefined}
        onExit={() => undefined}
      />,
      container,
    );

    expect(container.querySelector('nav [aria-current="page"]')?.textContent).toBe(label);
    expect(container.querySelector("main header h2")?.textContent).toBe(heading ?? label);
    // Only Keyboard shortcuts, which the navigation reaches through About, goes back.
    expect(container.querySelector('main header [aria-label="정보로 돌아가기"]') !== null).toBe(
      route.section === "shortcuts",
    );
    if (route.section === "host") {
      expect(container.querySelector("main header p")?.textContent).toBe("온라인");
      expect(container.querySelector("#host-titles-toggle-host-1")).not.toBeNull();
    }
    if (route.section === "display") {
      await vi.waitFor(() =>
        expect(container.querySelector("[data-text-selectable] section h3")).not.toBeNull(),
      );
    }

    const groups = Array.from(
      container.querySelectorAll("main section[aria-labelledby]"),
      (group) => {
        const title = group.querySelector("h3")?.textContent?.trim();
        const sheet = group.querySelector(":scope > .settings-group");
        // The text-ui role marks each row's label, including the disclosure trigger and content rows
        // with labels. Count labels so an explanatory row cannot hide a repeated title.
        const labels = Array.from(sheet?.children ?? [], (row) =>
          row.querySelector(".text-ui")?.textContent?.trim(),
        ).filter(Boolean);
        if (labels.length === 1) expect(labels[0], `Settings group "${title}"`).not.toBe(title);
        return { title, labels };
      },
    );
    if (route.section === "index" || route.section === "device") {
      expect(groups.map((group) => group.title)).toEqual(["이 기기", "알림", "기기 관리"]);
      expect(groups.at(-1)?.labels).toEqual(
        temporary ? ["기기 등록 해제"] : ["내 기기 추가", "기기 등록 해제"],
      );
    }
    if (route.section === "host") {
      expect(groups.map((group) => group.title)).toEqual([
        "개요",
        "에이전트",
        "제목 짓기",
        "사람과 기기",
        "공유 링크",
        "위험 영역",
      ]);
      expect(groups[0]?.labels.slice(0, 2)).toEqual(["이름", "Stoa 버전"]);
    }
    if (route.section === "about") {
      expect(groups.map((group) => group.title)).toEqual(["버전과 업데이트"]);
    }
  },
);

describe("Settings navigation", () => {
  test("the wide navigation lists this device, display, each Host and About", () => {
    const resize = wideScreen();
    const container = document.createElement("div");
    document.body.append(container);
    const onNavigate = vi.fn();
    const route = signal<SettingsRoute>({ section: "index" });
    unmount = mount(
      <SettingsPage
        route={route}
        settings={settings}
        hosts={[host, { ...host, id: "host-2", name: "Build Box", status: "offline" }]}
        versions={null}
        device={device("device")}
        onLogout={async () => undefined}
        onSave={async () => undefined}
        onUpdateHost={async () => undefined}
        onNavigate={onNavigate}
        onExit={() => undefined}
      />,
      container,
    );
    const items = Array.from(
      container.querySelectorAll<HTMLButtonElement>("aside nav button"),
      (button) => button.textContent,
    );
    expect(items).toEqual([
      "나와 이 기기",
      "화면과 입력",
      "Studio Mac온라인",
      "Build Box오프라인",
      "Host 추가",
      "정보",
    ]);
    // The page already shown does not open again.
    container.querySelector<HTMLButtonElement>('aside nav [aria-current="page"]')?.click();
    expect(onNavigate).not.toHaveBeenCalled();
    Array.from(container.querySelectorAll<HTMLButtonElement>("aside nav button"))
      .find((button) => button.textContent?.startsWith("Build Box"))
      ?.click();
    expect(onNavigate).toHaveBeenLastCalledWith("/settings/hosts/host-2");

    // Narrowing keeps the page that shows, with what is typed on it, until Settings moves.
    resize(false);
    expect(container.querySelector("main header h2")?.textContent).toBe("나와 이 기기");
    expect(container.querySelector("#settings-device-name")).not.toBeNull();
    resize(true);

    // About opens from the page under it that it marks.
    route.set({ section: "shortcuts" });
    const about = Array.from(
      container.querySelectorAll<HTMLButtonElement>("aside nav button"),
    ).find((button) => button.textContent === "정보");
    expect(about?.getAttribute("aria-current")).toBe("page");
    about?.click();
    expect(onNavigate).toHaveBeenLastCalledWith("/settings/about");
  });

  test("the narrow index lists every page and Host and goes back to it", () => {
    const resize = wideScreen();
    resize(false);
    const container = document.createElement("div");
    document.body.append(container);
    const onNavigate = vi.fn();
    const route = signal<SettingsRoute>({ section: "index" });
    unmount = mount(
      <SettingsPage
        route={route}
        settings={settings}
        hosts={[host]}
        versions={null}
        device={device("device")}
        onLogout={async () => undefined}
        onSave={async () => undefined}
        onUpdateHost={async () => undefined}
        onNavigate={onNavigate}
        onExit={() => undefined}
      />,
      container,
    );
    const main = () => required(container.querySelector("main"));
    expect(main().querySelector("header h2")?.textContent).toBe("설정");
    expect(main().querySelector("header p")).toBeNull();
    expect(main().querySelector("header [aria-label='설정으로 돌아가기']")).toBeNull();
    const rows = Array.from(
      main().querySelectorAll<HTMLButtonElement>("nav button"),
      (button) =>
        button.getAttribute("aria-label") ??
        button.querySelector(".font-medium")?.textContent ??
        button.textContent,
    );
    expect(rows).toEqual(["나와 이 기기", "화면과 입력", "Studio Mac 관리", "Host 추가", "정보"]);
    required(main().querySelector<HTMLButtonElement>("[aria-label='Studio Mac 관리']")).click();
    expect(onNavigate).toHaveBeenLastCalledWith("/settings/hosts/host-1");

    // Widened, the list stays the only navigation.
    resize(true);
    expect(main().querySelector("header h2")?.textContent).toBe("설정");
    expect(container.querySelector("aside")?.className).toBe("hidden");
    resize(false);

    route.set({ section: "display" });
    required(main().querySelector<HTMLButtonElement>("[aria-label='설정으로 돌아가기']")).click();
    expect(onNavigate).toHaveBeenLastCalledWith("/settings");
  });
});

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("missing element");
  return value;
}

describe("Host settings", () => {
  test("updates the Host name when the field is left", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const onUpdateHost = vi.fn(async () => undefined);
    unmount = mount(
      <SettingsPage
        route={{ section: "host", hostId: host.id }}
        settings={settings}
        hosts={[host]}
        versions={null}
        onLogout={async () => undefined}
        onSave={async () => undefined}
        onUpdateHost={onUpdateHost}
        onNavigate={() => undefined}
        onExit={() => undefined}
      />,
      container,
    );
    await tick();
    const name = container.querySelector<HTMLInputElement>("#host-settings-name");
    if (!name) throw new Error("missing Host name input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      name,
      "Build Server",
    );
    name.dispatchEvent(new Event("input", { bubbles: true }));
    name.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    await tick();
    expect(onUpdateHost).toHaveBeenLastCalledWith(host, "Build Server");
    expect(
      Array.from(container.querySelectorAll("button")).some(
        (button) => button.textContent === "저장",
      ),
    ).toBe(false);
  });
});

describe("Display and input settings", () => {
  test("opens from the settings navigation and the compact list", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const onNavigate = vi.fn();
    unmount = mount(
      <SettingsPage
        route={{ section: "index" }}
        settings={settings}
        hosts={[]}
        versions={null}
        onLogout={async () => undefined}
        onSave={async () => undefined}
        onUpdateHost={async () => undefined}
        onNavigate={onNavigate}
        onExit={() => undefined}
      />,
      container,
    );
    await tick();
    const entries = Array.from(container.querySelectorAll("button")).filter((button) =>
      button.textContent?.startsWith("화면과 입력"),
    );
    // The wide layout's side navigation and the compact layout's destination list.
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      entry.click();
      expect(onNavigate).toHaveBeenLastCalledWith("/settings/display");
    }
  });

  test("shows the Agent Pane's conversation settings under the header", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    unmount = mount(
      <SettingsPage
        route={{ section: "display" }}
        settings={settings}
        hosts={[]}
        versions={null}
        onLogout={async () => undefined}
        onSave={async () => undefined}
        onUpdateHost={async () => undefined}
        onNavigate={() => undefined}
        onExit={() => undefined}
      />,
      container,
    );
    const main = container.querySelector("main");
    expect(main?.querySelector("header h2")?.textContent).toBe("화면과 입력");
    await vi.waitFor(() =>
      expect(main?.querySelector("[data-text-selectable] section h3")?.textContent).toBe(
        "에이전트 대화",
      ),
    );
    expect(main?.querySelector('[role="switch"][aria-label="추론 자동 펼치기"]')).not.toBeNull();
    expect(
      Array.from(main?.querySelectorAll("section h3") ?? [], (title) => title.textContent),
    ).toEqual(["화면", "에이전트 대화", "보내기", "편집기", "터미널"]);
  });

  test("a device with browser Panes chooses where web links open", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const onSave = vi.fn(async () => undefined);
    unmount = mount(
      <SettingsPage
        route={{ section: "display" }}
        settings={settings}
        browserPanes
        hosts={[]}
        versions={null}
        onLogout={async () => undefined}
        onSave={onSave}
        onUpdateHost={async () => undefined}
        onNavigate={() => undefined}
        onExit={() => undefined}
      />,
      container,
    );
    const trigger = container.querySelector<HTMLElement>("#settings-web-links");
    expect(trigger?.textContent).toContain("Stoa 브라우저 패널");
    trigger?.click();
    const option = await vi.waitFor(() => {
      const found = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (item) => item.textContent?.includes("외부 브라우저"),
      );
      if (!found) throw new Error("no option");
      return found;
    });
    option.click();
    await vi.waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ webLinks: "external" })),
    );
  });
});

test.each([
  { desktop: true, mac: true },
  { desktop: true, mac: false },
  { desktop: false, mac: true },
  { desktop: false, mac: false },
])("lists every app and Agent Pane shortcut on $desktop desktop, $mac Mac", (environment) => {
  document.documentElement.dataset.client = environment.desktop ? "desktop" : "web";
  document.documentElement.dataset.nativePlatform = environment.mac ? "macos" : "windows";
  const container = document.createElement("div");
  document.body.append(container);
  unmount = mount(
    <SettingsPage
      route={{ section: "shortcuts" }}
      settings={settings}
      hosts={[]}
      versions={null}
      onLogout={async () => undefined}
      onSave={async () => undefined}
      onUpdateHost={async () => undefined}
      onNavigate={() => undefined}
      onExit={() => undefined}
    />,
    container,
  );
  const page = container.querySelector("main");
  expect(
    Array.from(page?.querySelectorAll("section h3") ?? [], (title) => title.textContent),
  ).toEqual(["워크스페이스와 탭", "패널", "에이전트", "에이전트 패널"]);
  const definitions = [
    ...APP_SHORTCUTS.map(({ action, label }) => ({
      label,
      keys: shortcutLabel(action, environment).split(" → "),
    })),
    ...paneShortcuts(environment.mac).map(({ label, chord }) => ({
      label,
      keys: chord.map((step) => writeKeys(step, environment.mac)),
    })),
  ];
  const rows = Array.from(page?.querySelectorAll(".settings-group > div") ?? []);
  expect(rows).toHaveLength(definitions.length);
  for (const definition of definitions) {
    const row = rows.find((row) => row.firstElementChild?.textContent === definition.label);
    expect(row, definition.label).toBeDefined();
    expect(Array.from(row?.querySelectorAll("kbd") ?? [], (key) => key.textContent)).toEqual(
      definition.keys,
    );
  }
});
