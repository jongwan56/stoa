// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { mount, signal } from "@stoa/view";
import { afterEach, expect, test, vi } from "vitest";
import type { DaemonProjection } from "../generated/v3-server-message.schema";
import { nativeDaemonPickerMode, openNativeDaemonPicker } from "../native-bridge";
import type { ConnectionState } from "../use-projection";
import { DaemonSwitcher } from "./daemon-switcher";

vi.mock("../native-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../native-bridge")>()),
  nativeDaemonPickerMode: vi.fn(async () => "web"),
  openNativeDaemonPicker: vi.fn(async () => undefined),
}));

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const mac: DaemonProjection = {
  id: "mac",
  name: "개발 Mac",
  revision: 0,
  status: "online",
};
const home: DaemonProjection = { ...mac, id: "home", name: "홈 서버", status: "offline" };

async function render({
  connection = "online",
  daemons = [mac],
  maintenance = null,
}: {
  connection?: ConnectionState;
  daemons?: DaemonProjection[];
  maintenance?: string | null;
} = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const daemon = signal<DaemonProjection | null>(daemons[0] ?? null);
  unmount = mount(
    <DaemonSwitcher
      daemon={daemon}
      daemons={daemons}
      localId={null}
      connection={connection}
      maintenance={maintenance}
      onSelect={(id) => daemon.set(daemons.find((host) => host.id === id) ?? null)}
      onError={vi.fn()}
    />,
    container,
  );
  await settle();
  const open = async () => {
    const trigger = container.querySelector("button");
    expect(trigger).not.toBeNull();
    trigger?.click();
    await settle();
  };
  return { container, open };
}

test("a browser with one Daemon shows its name and connection", async () => {
  const { container } = await render();
  expect(container.querySelector("button")).toBeNull();
  expect(container.textContent).toContain("개발 Mac");
  expect(container.querySelector('[role="status"]')?.textContent).toBe("온라인");
});

test("shows what the Host's Stoa is doing to itself beside its name", async () => {
  const { container } = await render({ maintenance: "업데이트 중" });
  const status = container.querySelector('[role="status"]');
  expect(status?.textContent).toBe("업데이트 중");
  expect(status?.className).not.toContain("sr-only");
});

test("keeps the Daemon's name visible while the Server reconnects", async () => {
  const { container } = await render({ connection: "reconnecting" });
  expect(container.textContent).toContain("개발 Mac");
  expect(container.querySelector('[role="status"]')?.textContent).toBe("재연결 중");
  expect(container.querySelector(".status-dot")?.className).toContain("bg-warning");
});

test("a browser can view an offline Daemon and see that it is selected", async () => {
  const { container, open } = await render({ daemons: [mac, home] });
  await open();
  const selected = () => document.querySelector('[role="menuitemradio"][aria-checked="true"]');
  expect(selected()?.textContent).toContain("개발 Mac");
  const target = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(
    (item) => item.textContent?.includes("홈 서버"),
  );
  expect(target).toBeDefined();
  target?.click();
  await settle();
  expect(container.querySelector("button")?.getAttribute("aria-label")).toContain(
    "홈 서버 · 오프라인",
  );
  await open();
  expect(selected()?.textContent).toContain("홈 서버");
});

test("the installed app opens its own chooser with the current Daemon marked", async () => {
  vi.mocked(nativeDaemonPickerMode).mockResolvedValueOnce("native");
  const { container, open } = await render();
  const button = container.querySelector("button");
  expect(button?.getAttribute("aria-haspopup")).toBe("menu");
  let close!: () => void;
  vi.mocked(openNativeDaemonPicker).mockReturnValueOnce(
    new Promise((resolve) => {
      close = resolve;
    }),
  );
  await open();
  expect(button?.getAttribute("aria-expanded")).toBe("true");
  await open();
  expect(openNativeDaemonPicker).toHaveBeenCalledExactlyOnceWith(mac.id, [mac], button);
  expect(document.querySelector('[role="menu"]')).toBeNull();
  close();
  await settle();
  expect(button?.getAttribute("aria-expanded")).toBe("false");
});

test("the bundled Host menu keeps the original selection indices after sorting", () => {
  const page = readFileSync(
    `${import.meta.dirname}/../../../desktop/start/daemon-picker.html`,
    "utf8",
  );
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const view = frame.contentWindow;
  if (!view) throw new Error("Missing picker view");
  const postMessage = vi.fn();
  const doc = view.document;
  doc.open();
  Object.assign(view, { ipc: { postMessage } });
  doc.write(page);
  doc.close();
  expect(postMessage).toHaveBeenCalledWith("load");
  const menu = view as Window & {
    showPicker(anchor: object): void;
    showHosts(catalog: object): void;
  };
  menu.showPicker({ left: 0.1, top: 0.8, dark: true, language: "ko" });
  const choices = [
    { origin: "https://z.example", name: "Mac", status: "sleeping", selected: true },
    { origin: "https://a.example", name: "Mac", status: "online", selected: false },
  ];
  menu.showHosts({ choices, incomplete: true });
  expect(doc.documentElement.classList.contains("dark")).toBe(true);
  const rows = doc.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]');
  expect(rows[0]?.textContent).toContain("Mac · a.example");
  expect(rows[1]?.textContent).toContain("Mac · z.example절전 중");
  expect(doc.activeElement).toBe(rows[1]);
  rows[0]?.click();
  expect(postMessage).toHaveBeenLastCalledWith("1");
  doc.querySelector<HTMLButtonElement>("#retry")?.click();
  expect(postMessage).toHaveBeenLastCalledWith("load");
  doc.body.click();
  expect(postMessage).toHaveBeenLastCalledWith("close");
});
