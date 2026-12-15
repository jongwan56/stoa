// @vitest-environment jsdom

import { type Child, mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { HostAgentsContext, hostAgentsState } from "../host-agents";
import type { AppUpdateEvent } from "../native-bridge";
import type { InstalledApp, Releases } from "../releases";
import { WEB_BUILD } from "../versions";
import { AppVersionSettings } from "./app-releases";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Runs `fn`, then lets the promises it started settle. */
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
};
/** Mounts `view` in the container in place of what was there. */
function render(view: Child) {
  unmount?.();
  unmount = mount(view, container);
}

const bridge = vi.hoisted(() => ({
  inNativeShell: vi.fn(() => false),
  openExternalUrl: vi.fn(async (_url: string) => {}),
  nativeEnvironment: vi.fn(
    async (): Promise<{ platform: string; capabilities: string[] } | null> => null,
  ),
  startAndroidDownload: vi.fn(async (_request: { url: string; fileName: string }) => undefined),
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
const telemetry = vi.hoisted(() => ({ recordTelemetry: vi.fn() }));
vi.mock("../telemetry", () => telemetry);

const releases: Releases = {
  checkedAt: 10,
  downloads: [
    {
      product: "desktop",
      platform: "macos-arm64",
      version: "0.2.60",
      name: "Stoa_0.2.60_aarch64.dmg",
      size: 15_308_390,
      sha256: "0f".repeat(32),
      url: "https://central.example/releases/Stoa_0.2.60_aarch64.dmg",
    },
    {
      product: "daemon",
      platform: "macos-arm64",
      version: "0.2.141",
      name: "stoa-daemon-0.2.141-macos-arm64.tar.gz",
      size: 11_744_051,
      sha256: "0f".repeat(32),
      url: "https://central.example/releases/stoa-daemon-0.2.141-macos-arm64.tar.gz",
    },
  ],
};

let container: HTMLDivElement;
let unmount: (() => void) | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(async () => {
  unmount?.();
  unmount = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  bridge.inNativeShell.mockReturnValue(false);
});

function link(name: string) {
  const element = Array.from(container.querySelectorAll("a")).find(
    (link) => link.textContent === name,
  );
  if (!element) throw new Error(`missing ${name}`);
  return element;
}

test("lists the client releases as links and leaves Host downloads to Host 추가", async () => {
  const [desktop] = releases.downloads;
  if (!desktop) throw new Error("missing Desktop release fixture");
  const clients = [
    desktop,
    { ...desktop, platform: "windows-x64", name: "Stoa.exe" },
    { ...desktop, product: "android", platform: "android", name: "Stoa.apk" },
  ] satisfies Releases["downloads"];
  await act(() =>
    render(
      <AppVersionSettings
        versions={null}
        app={null}
        releases={{ ...releases, downloads: [...clients, ...releases.downloads.slice(1)] }}
      />,
    ),
  );
  const downloads = Array.from(container.querySelectorAll('a[data-variant="link"]'));
  expect(downloads.map((item) => item.getAttribute("download"))).toEqual(
    clients.map((item) => item.name),
  );
  expect(container.textContent).toContain("Apple 공증");
  const dmg = link("Desktop 앱 · macOS (Apple Silicon)");
  expect(dmg.href).toBe(desktop.url);
});

test("opens release files in the system browser from an installed app", async () => {
  bridge.inNativeShell.mockReturnValue(true);
  await act(async () =>
    render(
      <AppVersionSettings
        versions={null}
        app={{ platform: "macos", shellVersion: "0.2.57" }}
        releases={releases}
      />,
    ),
  );

  expect(versionRow().querySelector("code")?.textContent).toBe("0.2.57");
  expect(versionRow().textContent).toContain("새 버전 0.2.60");
  const update = link("Desktop 앱 · macOS (Apple Silicon)");
  const click = new MouseEvent("click", { bubbles: true, cancelable: true });
  await act(async () => update.dispatchEvent(click));
  expect(click.defaultPrevented).toBe(true);
  expect(bridge.openExternalUrl).toHaveBeenCalledWith(releases.downloads[0]?.url);
});

// The Android app keeps its own Server's addresses in its WebView, where a link saves nothing.
test("the Android app downloads its own Server's release files itself", async () => {
  bridge.inNativeShell.mockReturnValue(true);
  const url = `${window.location.origin}/downloads/android/android`;
  const own: Releases = {
    checkedAt: 10,
    downloads: [
      {
        product: "android",
        platform: "android",
        version: "0.2.25",
        name: "stoa-android-0.2.25.apk",
        size: 23_645_252,
        sha256: "0f".repeat(32),
        url,
      },
    ],
  };
  const press = async () => {
    const link = required(container.querySelector<HTMLAnchorElement>('a[data-variant="link"]'));
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => link.dispatchEvent(click));
    expect(click.defaultPrevented).toBe(true);
  };
  await act(async () =>
    render(
      <AppVersionSettings
        versions={null}
        app={{ platform: "android", shellVersion: "0.2.26" }}
        releases={own}
      />,
    ),
  );

  bridge.nativeEnvironment.mockResolvedValue({
    platform: "android",
    capabilities: ["releaseDownloadV1"],
  });
  await press();
  expect(bridge.startAndroidDownload).toHaveBeenCalledWith({
    url,
    fileName: "stoa-android-0.2.25.apk",
  });
  expect(container.textContent).toContain("다운로드를 시작했습니다");
  expect(bridge.openExternalUrl).not.toHaveBeenCalled();
});

test("reports the installed app as current, ahead or unknown without a download", async () => {
  const show = (shellVersion: string, list: Releases | null | undefined) =>
    act(async () =>
      render(
        <AppVersionSettings
          versions={null}
          app={{ platform: "macos", shellVersion }}
          releases={list}
        />,
      ),
    );
  const app = versionRow;

  await show("0.2.60", releases);
  expect(app()?.textContent).toContain("최신 버전");
  expect(app()?.querySelector("a")).toBeNull();
  await show("0.2.61", releases);
  expect(app()?.textContent).toContain("최신 릴리스보다 앞선 버전");
  await show("0.2.57", { ...releases, downloads: releases.downloads.slice(1) });
  expect(app()?.textContent).toContain("확인 불가");
  expect(app()?.querySelector("a")).toBeNull();
  await show("0.2.57", null);
  expect(app()?.textContent).toContain("확인 불가");
  expect(container.textContent).toContain("릴리스 정보를 불러오지 못했습니다.");
  expect(container.querySelector("a")).toBeNull();
});

test("the browser reuses the Web update confirmation and an installed shell adds its diagnostics", async () => {
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const versions = {
    web: { version: `${WEB_BUILD.version}-next`, commit: "fedcba987" },
    server: { version: "0.2.60", commit: "abcdef012" },
    latestDaemon: { version: "0.2.141", checkedAt: 10 },
    daemons: {},
  };
  const app = signal<InstalledApp | null>(null);
  const agents = hostAgentsState({
    host: {
      agents: [
        {
          id: "codex",
          label: "Custom label",
          enabled: true,
          available: true,
          cli: { installed: "0.177.1", path: "/private/bin/codex", outdated: false },
        },
      ],
      titles: { enabled: false, agent: "codex" },
    },
  });
  await act(() =>
    render(
      <HostAgentsContext.Provider value={() => agents}>
        <AppVersionSettings app={app} releases={releases} versions={versions} />
      </HostAgentsContext.Provider>,
    ),
  );
  expect(versionRow().textContent).toContain(`새 버전 ${versions.web.version}`);
  const press = async (label: string, root: ParentNode = container) =>
    act(() =>
      required(
        Array.from(root.querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === label,
        ),
      ).click(),
    );
  await press("새로고침");
  expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
    "지금 업데이트할까요?",
  );
  await press("나중에", document);
  expect(container.querySelector("dl")).toBeNull();
  await press("진단 정보");
  await press("복사");
  const diagnostics = [
    `현재 웹: ${WEB_BUILD.version}${WEB_BUILD.commit ? ` · ${WEB_BUILD.commit.slice(0, 7)}` : ""}`,
    `배포된 웹: ${versions.web.version} · fedcba9`,
    "서버: 0.2.60 · abcdef0",
    "최신 Host용 Stoa: 0.2.141",
    "Host 1 · codex: 0.177.1",
  ];
  expect(writeText).toHaveBeenLastCalledWith(diagnostics.join("\n"));
  expect(container.textContent).toContain("진단 정보를 복사했습니다.");

  for (const platform of ["macos", "windows", "android"] as const) {
    await act(() => app.set({ platform, shellVersion: "0.2.57" }));
    expect(container.querySelector("dl dt")?.textContent).toBe("앱");
    expect(container.querySelector("dl dd")?.textContent).toBe(`0.2.57 · ${platform}`);
    await press("복사");
    expect(writeText).toHaveBeenLastCalledWith(
      [`앱: 0.2.57 · ${platform}`, ...diagnostics].join("\n"),
    );
  }
});

const updatable: Releases = {
  ...releases,
  downloads: releases.downloads.map((download) =>
    download.product === "desktop"
      ? {
          ...download,
          update: {
            url: "https://central.example/downloads/desktop/macos-arm64/update",
            signature: "c2ln",
          },
        }
      : download,
  ),
};

function versionRow() {
  return required(container.querySelector(".settings-group > div"));
}

test("updates an app that can install the release itself, showing each step", async () => {
  let send: (event: AppUpdateEvent) => void = () => {};
  let finish: () => void = () => {};
  bridge.installAppUpdate.mockImplementation(
    (_version, onEvent) =>
      new Promise<void>((resolve) => {
        send = onEvent;
        finish = resolve;
      }),
  );
  await act(async () =>
    render(
      <AppVersionSettings
        versions={null}
        app={{ platform: "macos", shellVersion: "0.2.57", canUpdate: true }}
        releases={updatable}
      />,
    ),
  );
  const button = required(
    versionRow().querySelector<HTMLButtonElement>('button[aria-label="0.2.60(으)로 업데이트"]'),
  );
  expect(link("Desktop 앱 · macOS (Apple Silicon)").href).toBe(releases.downloads[0]?.url);

  await act(async () => button.click());
  expect(bridge.checkAppUpdate).toHaveBeenCalled();
  expect(bridge.installAppUpdate).toHaveBeenCalledWith("0.2.60", expect.any(Function));
  expect(button.disabled).toBe(true);
  await act(async () => send({ type: "progress", downloaded: 5, total: 10 }));
  expect(versionRow().querySelector('[role="status"]')?.textContent).toBe("내려받는 중 50%");
  await act(async () => send({ type: "installing" }));
  expect(versionRow().querySelector('[role="status"]')?.textContent).toBe("설치 중…");
  await act(async () => finish());
  expect(versionRow().querySelector('[role="status"]')?.textContent).toBe("다시 시작하는 중…");
});

test("explains a failed update and offers it again", async () => {
  bridge.installAppUpdate.mockRejectedValueOnce(
    new bridge.AppUpdateError("signature", "signature mismatch"),
  );
  await act(async () =>
    render(
      <AppVersionSettings
        versions={null}
        app={{ platform: "windows", shellVersion: "0.2.57", canUpdate: true }}
        releases={{
          ...updatable,
          downloads: updatable.downloads.map((download) => ({
            ...download,
            platform: "windows-x64" as const,
          })),
        }}
      />,
    ),
  );
  const button = required(versionRow().querySelector<HTMLButtonElement>("button"));
  await act(async () => button.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "업데이트 파일의 서명을 확인하지 못해 설치하지 않았습니다.",
  );
  expect(button.disabled).toBe(false);
  expect(versionRow().textContent).toContain("새 버전 0.2.60");
  expect(telemetry.recordTelemetry).toHaveBeenCalledWith("desktop.app_update_failed", {
    tags: { code: "signature", version: "0.2.60" },
  });
});

test("offers only the download to an app or a Server without updates", async () => {
  const show = (canUpdate: boolean, list: Releases) =>
    act(async () =>
      render(
        <AppVersionSettings
          versions={null}
          app={{ platform: "macos", shellVersion: "0.2.57", canUpdate }}
          releases={list}
        />,
      ),
    );
  await show(false, updatable);
  expect(versionRow().querySelector("button")).toBeNull();
  expect(container.querySelector('a[data-variant="link"]')).not.toBeNull();
  await show(true, releases);
  expect(versionRow().querySelector("button")).toBeNull();
  expect(container.querySelector('a[data-variant="link"]')).not.toBeNull();
});

const android: Releases = {
  checkedAt: 10,
  downloads: [
    {
      product: "android",
      platform: "android",
      version: "0.2.25",
      name: "stoa-android-0.2.25.apk",
      size: 6_402_113,
      sha256: "0f".repeat(32),
      url: "https://stoa.example/downloads/android/android",
    },
  ],
};

test("updates an Android app from the APK, through its permission and confirmation", async () => {
  let send: (event: AppUpdateEvent) => void = () => {};
  bridge.installAppUpdate.mockImplementation(
    (_version, onEvent) =>
      new Promise<void>(() => {
        send = onEvent;
      }),
  );
  bridge.checkAppUpdate.mockResolvedValueOnce("0.2.25");
  await act(async () =>
    render(
      <AppVersionSettings
        versions={null}
        app={{ platform: "android", shellVersion: "0.2.24", canUpdate: true }}
        releases={android}
      />,
    ),
  );
  // The APK is the update: no package beside it is needed.
  const button = required(
    versionRow().querySelector<HTMLButtonElement>('button[aria-label="0.2.25(으)로 업데이트"]'),
  );
  expect(container.querySelector('a[data-variant="link"]')).not.toBeNull();

  await act(async () => button.click());
  expect(bridge.installAppUpdate).toHaveBeenCalledWith("0.2.25", expect.any(Function));
  const status = () => versionRow().querySelector('[role="status"]')?.textContent;
  await act(async () => send({ type: "permission" }));
  expect(status()).toBe("설정에서 ‘이 출처 허용’을 켠 뒤 돌아오세요");
  await act(async () => send({ type: "progress", downloaded: 1, total: 4 }));
  expect(status()).toBe("내려받는 중 25%");
  await act(async () => send({ type: "installing" }));
  expect(status()).toBe("설치 중… 앱이 곧 닫힙니다");
  await act(async () => send({ type: "confirming" }));
  expect(status()).toBe("Android 확인 창에서 업데이트를 누르세요");
  expect(button.disabled).toBe(true);
});

test("explains each way an Android update can fail", async () => {
  const cases: [string, string][] = [
    ["permission", "Stoa의 ‘출처를 알 수 없는 앱 설치’가 꺼져 있어 업데이트하지 못했습니다."],
    ["network", "업데이트를 내려받지 못했습니다."],
    ["checksum", "내려받은 파일이 Server가 알린 SHA-256과 달라 설치하지 않았습니다."],
    ["aborted", "업데이트 설치를 취소했습니다."],
    [
      "blocked",
      "기기 정책이나 보안 기능(Samsung 자동 차단, Google Play 프로텍트 등)이 설치를 막았습니다.",
    ],
    ["verification", "Android의 개발자 인증이 설치를 막았습니다."],
    ["signature", "설치된 앱과 서명이 달라 Android가 업데이트를 거부했습니다."],
    ["storage", "저장 공간이 부족해 업데이트를 설치하지 못했습니다."],
  ];
  await act(async () =>
    render(
      <AppVersionSettings
        versions={null}
        app={{ platform: "android", shellVersion: "0.2.24", canUpdate: true }}
        releases={android}
      />,
    ),
  );
  for (const [code, message] of cases) {
    bridge.installAppUpdate.mockRejectedValueOnce(new bridge.AppUpdateError(code, code));
    const button = required(versionRow().querySelector<HTMLButtonElement>("button"));
    await act(async () => button.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(message);
    expect(button.disabled).toBe(false);
    expect(telemetry.recordTelemetry).toHaveBeenLastCalledWith("android.app_update_failed", {
      tags: { code, version: "0.2.25" },
    });
  }
});

test("offers an older Android app only the download", async () => {
  await act(async () =>
    render(
      <AppVersionSettings
        versions={null}
        app={{ platform: "android", shellVersion: "0.2.24" }}
        releases={android}
      />,
    ),
  );
  expect(versionRow().querySelector("button")).toBeNull();
  expect(container.querySelector('a[data-variant="link"]')).not.toBeNull();
});

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("missing element");
  return value;
}
