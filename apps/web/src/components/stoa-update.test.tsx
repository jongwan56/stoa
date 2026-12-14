// @vitest-environment jsdom
import { type Child, mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AppUpdateEvent } from "../native-bridge";
import type { InstalledApp, ReleaseDownload } from "../releases";
import { type Versions, WEB_BUILD } from "../versions";
import { type StoaUpdate, StoaUpdateButton, stoaUpdate } from "./stoa-update";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Runs `fn`, then lets the promises it started settle. */
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
};

const bridge = vi.hoisted(() => ({
  inNativeShell: vi.fn(() => true),
  openExternalUrl: vi.fn(async (_url: string) => {}),
  nativeEnvironment: vi.fn(async () => null),
  startAndroidDownload: vi.fn(async () => undefined),
  checkAppUpdate: vi.fn(async (): Promise<string | null> => "0.2.60"),
  installAppUpdate: vi.fn(
    async (_version: string, _onEvent: (event: AppUpdateEvent) => void): Promise<void> => {},
  ),
  AppUpdateError: class AppUpdateError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock("../native-bridge", () => bridge);
vi.mock("../telemetry", () => ({ recordTelemetry: vi.fn() }));

const app: InstalledApp = { platform: "macos", shellVersion: "0.2.57", canUpdate: true };
const release: ReleaseDownload = {
  product: "desktop",
  platform: "macos-arm64",
  version: "0.2.60",
  name: "Stoa_0.2.60_aarch64.dmg",
  size: 15_308_390,
  sha256: "0f".repeat(32),
  url: "https://central.example/releases/Stoa_0.2.60_aarch64.dmg",
  update: { url: "https://central.example/releases/Stoa.app.tar.gz", signature: "c2ln" },
};

function versions(version: string): Versions {
  return {
    server: WEB_BUILD,
    web: { version, commit: WEB_BUILD.commit },
    latestDaemon: null,
    daemons: {},
  };
}

let container: HTMLDivElement;
let unmount: (() => void) | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.replaceChildren();
  vi.clearAllMocks();
});

function render(view: Child) {
  unmount?.();
  unmount = mount(view, container);
}

function trigger() {
  return container.querySelector<HTMLButtonElement>(".stoa-update");
}

function dialogButton(slot: "action" | "cancel") {
  const button = document.querySelector<HTMLButtonElement>(`[data-slot="alert-dialog-${slot}"]`);
  if (!button) throw new Error(`missing ${slot}`);
  return button;
}

test("offers a newer app before a newer Web, and nothing once both are current", async () => {
  const deployed = signal(versions(`${WEB_BUILD.version}-next`));
  const installable = signal<ReleaseDownload | null>(release);
  const update = stoaUpdate(deployed, () => app, installable);
  await act(() => render(<StoaUpdateButton update={update} />));
  expect(trigger()?.getAttribute("aria-label")).toBe("앱 업데이트 준비됨 · 0.2.60");

  await act(() => installable.set(null));
  expect(trigger()?.getAttribute("aria-label")).toBe(`업데이트 준비됨 · ${WEB_BUILD.version}-next`);
  await act(async () => trigger()?.click());
  expect(document.body.textContent).toContain("지금 업데이트할까요?");
  await act(async () => dialogButton("cancel").click());
  expect(trigger()).not.toBeNull();

  await act(() => deployed.set(versions(WEB_BUILD.version)));
  expect(trigger()).toBeNull();
});

test("asks before installing the app and stays open until the app restarts", async () => {
  let send: (event: AppUpdateEvent) => void = () => {};
  bridge.installAppUpdate.mockImplementation(
    (_version, onEvent) =>
      new Promise<void>(() => {
        send = onEvent;
      }),
  );
  const update: StoaUpdate = { kind: "app", app, release };
  await act(() => render(<StoaUpdateButton update={update} />));
  await act(async () => trigger()?.click());
  expect(document.body.textContent).toContain("0.2.57에서 0.2.60(으)로 업데이트합니다.");

  await act(async () => dialogButton("action").click());
  expect(bridge.installAppUpdate).toHaveBeenCalledWith("0.2.60", expect.any(Function));
  await act(async () => send({ type: "progress", downloaded: 5, total: 10 }));
  expect(document.querySelector('[role="alertdialog"] [role="status"]')?.textContent).toBe(
    "내려받는 중 50%",
  );
  expect(dialogButton("cancel").disabled).toBe(true);
  await act(async () =>
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
});

test("explains a failed app update in the dialog and offers it again", async () => {
  bridge.installAppUpdate.mockRejectedValueOnce(new bridge.AppUpdateError("network", "offline"));
  await act(() => render(<StoaUpdateButton update={{ kind: "app", app, release }} />));
  await act(async () => trigger()?.click());
  await act(async () => dialogButton("action").click());
  expect(document.querySelector('[role="alertdialog"] [role="alert"]')?.textContent).toContain(
    "업데이트를 내려받지 못했습니다",
  );
  expect(dialogButton("action").disabled).toBe(false);
});

test("a page that must reload says so in words", async () => {
  await act(() => render(<StoaUpdateButton update={{ kind: "reload" }} />));
  expect(trigger()?.textContent).toBe("새로 고침");
  await act(async () => trigger()?.click());
  expect(document.body.textContent).toContain("지금 업데이트할까요?");
});
