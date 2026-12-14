// @vitest-environment jsdom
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
  expect(container.querySelector("button")?.getAttribute("aria-haspopup")).toBe("dialog");
  await open();
  expect(openNativeDaemonPicker).toHaveBeenCalledWith(mac.id, [mac]);
  expect(document.querySelector('[role="menu"]')).toBeNull();
});
