// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  environment: null as null | { platform: string; capabilities: string[] },
  fileManager: null as string | null,
  finished: true,
  saved: null as null | ((success: boolean) => void),
  android: vi.fn(async (request: { url: string; fileName: string }) => ({
    ...request,
    id: "42",
    createdAt: 0,
    status: 1,
    reason: 0,
    bytes: 0,
    total: -1,
  })),
  open: vi.fn(async (_request: unknown) => "opened" as const),
  setOpener: vi.fn(),
  order: [] as string[],
}));
vi.mock("@stoa/agent-core/local-files", () => ({ setLocalFileOpener: mocks.setOpener }));
vi.mock("./native-bridge", () => ({
  nativeEnvironment: async () => mocks.environment,
  localFileManager: async () => mocks.fileManager,
  openHostFile: mocks.open,
  startAndroidDownload: mocks.android,
  watchDesktopDownload: async () => {
    mocks.order.push("watch");
    // Like the app, the file is only saved after the page started its download.
    return { finished: new Promise<boolean>((resolve) => (mocks.saved = resolve)) };
  },
}));

vi.mock("./telemetry", () => ({ recordTelemetry: vi.fn() }));

import { installLocalFileOpener, startHostDownload } from "./host-files";

const url = `${window.location.origin}/api/daemons/host-1/downloads/session-1`;
const report = { info: vi.fn(), error: vi.fn() };
let clicked: { href: string; download: string }[] = [];
const fetchMock = vi.fn();

beforeEach(() => {
  mocks.environment = null;
  mocks.fileManager = null;
  mocks.finished = true;
  mocks.saved = null;
  mocks.order = [];
  clicked = [];
  report.info.mockClear();
  report.error.mockClear();
  mocks.android.mockClear();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response("x", { status: 206 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    mocks.order.push("click");
    clicked.push({ href: this.href, download: this.download });
    mocks.saved?.(mocks.finished);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const start = () =>
  startHostDownload({ daemonId: "host-1", sessionId: "session-1", fileName: "clip.mp4", report });

it("browsers stream the checked download route to disk under the file's name", async () => {
  await start();
  const [address, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(address).toBe(url);
  expect(init.cache).toBe("no-store");
  // The Server answers why a download is unavailable in this device's language.
  const { language } = await import("@/i18n/text");
  expect(Object.fromEntries(new Headers(init.headers))).toEqual({
    range: "bytes=0-0",
    "accept-language": language,
  });
  expect(clicked).toEqual([{ href: url, download: "clip.mp4" }]);
});

it("an unavailable download reports the Server's reason instead of saving an error page", async () => {
  fetchMock.mockResolvedValue(new Response("Host가 오프라인입니다.", { status: 409 }));
  await expect(start()).rejects.toThrow("Host가 오프라인입니다.");
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ code: "unauthorized", message: "로그인이 필요합니다." }), {
      status: 401,
    }),
  );
  await expect(start()).rejects.toThrow("로그인이 필요합니다.");
  expect(clicked).toEqual([]);
  // An empty file has no first byte; its download is still valid.
  fetchMock.mockResolvedValue(new Response("", { status: 416 }));
  await start();
  expect(clicked).toHaveLength(1);
});

it("Android hands the download to its download manager", async () => {
  mocks.environment = { platform: "android", capabilities: ["downloadV1"] };
  await start();
  expect(mocks.android).toHaveBeenCalledWith({ url, fileName: "clip.mp4" });
  expect(report.info).toHaveBeenCalledOnce();
  expect(clicked).toEqual([]);
});

it("the macOS app reports where the download went, listening before it starts", async () => {
  mocks.environment = { platform: "macos", capabilities: ["downloadV1"] };
  await start();
  expect(mocks.order).toEqual(["watch", "click"]);
  expect(report.info.mock.calls).toEqual([
    ["clip.mp4 다운로드를 시작했습니다."],
    ["clip.mp4을(를) 다운로드 폴더에 저장했습니다."],
  ]);
  mocks.finished = false;
  await start();
  expect(report.error).toHaveBeenCalledWith("clip.mp4을(를) 받지 못했습니다.");
  // Windows' WebView shows its own download UI.
  mocks.environment = { platform: "windows", capabilities: ["fileOpenV1"] };
  clicked = [];
  await start();
  expect(clicked).toHaveLength(1);
});

it("only a Desktop app that can open files registers the Host's file opener", async () => {
  await installLocalFileOpener();
  expect(mocks.setOpener).not.toHaveBeenCalled();
  mocks.fileManager = "Finder";
  await installLocalFileOpener();
  const opener = mocks.setOpener.mock.calls[0]?.[0];
  expect(opener.label).toBe("Finder");
  await opener.reveal("/work/clip.mp4");
  expect(mocks.open).toHaveBeenLastCalledWith({ path: "/work/clip.mp4", reveal: true });
  await expect(opener.open("/work")).resolves.toBe("opened");
});
