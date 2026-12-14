// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  cancel: vi.fn(),
  start: vi.fn(),
  dismiss: vi.fn(),
  record: vi.fn(),
  flush: vi.fn(),
}));
vi.mock("../native-bridge", () => ({
  nativeEnvironment: async () => ({ platform: "android", capabilities: ["downloadStatusV1"] }),
  androidDownloads: mocks.list,
  cancelAndroidDownload: mocks.cancel,
  startAndroidDownload: mocks.start,
  dismissAndroidDownload: mocks.dismiss,
}));
vi.mock("../telemetry", () => ({ recordTelemetry: mocks.record, flushTelemetry: mocks.flush }));

import { AndroidDownloadStatus } from "./android-download-status";

let container: HTMLDivElement;
let unmount: (() => void) | undefined;
const settle = () => vi.advanceTimersByTimeAsync(0);
const item = {
  id: "42",
  key: "stable",
  url: "https://stoa.example.com/api/daemons/00000000-0000-0000-0000-000000000000/downloads/00000000-0000-0000-0000-000000000001",
  fileName: "test.apk",
  createdAt: 1000,
  status: 4,
  reason: 2,
  bytes: 0,
  total: 100,
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  container = document.createElement("div");
  document.body.append(container);
  mocks.list.mockResolvedValue({ items: [item] });
});
afterEach(async () => {
  unmount?.();
  unmount = undefined;
  container.remove();
  vi.useRealTimers();
});
async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find(
    (value) => value.textContent === text,
  );
  if (!button) throw new Error(`Missing ${text}`);
  button.click();
  await settle();
}
it("restores a pending download and cancels its system request", async () => {
  unmount = mount(<AndroidDownloadStatus />, container);
  await settle();
  expect(container.textContent).toContain("파일은 서버를 거쳐 암호화 없이 전달됩니다.");
  expect(container.textContent).toContain("네트워크 연결 대기");
  await click("취소");
  expect(mocks.cancel).toHaveBeenCalledWith("42");
  expect(container.textContent).not.toContain("test.apk");
});
it("retries a failed download with the same duplicate identity", async () => {
  mocks.list.mockResolvedValue({ items: [{ ...item, status: 16, reason: 503 }] });
  unmount = mount(<AndroidDownloadStatus />, container);
  await settle();
  expect(container.textContent).toContain("503");
  await click("다시 받기");
  expect(mocks.cancel).toHaveBeenCalledWith("42");
  expect(mocks.start).toHaveBeenCalledWith({
    url: item.url,
    fileName: item.fileName,
    key: "stable",
  });
});
it("dismisses completed history without removing the downloaded file", async () => {
  mocks.list.mockResolvedValue({ items: [{ ...item, status: 8 }] });
  unmount = mount(<AndroidDownloadStatus />, container);
  await settle();
  await click("닫기");
  expect(mocks.dismiss).toHaveBeenCalledWith("42");
  expect(mocks.cancel).not.toHaveBeenCalled();
});
it("sends content-free diagnostics and shows a stalled request", async () => {
  unmount = mount(<AndroidDownloadStatus />, container);
  await settle();
  await vi.advanceTimersByTimeAsync(33000);
  expect(container.textContent).toContain("진행이 지연");
  await click("진단 보내기");
  expect(mocks.flush).toHaveBeenCalledOnce();
  expect(mocks.record).toHaveBeenCalledWith(
    "download.manual",
    expect.objectContaining({ values: expect.objectContaining({ status: 4, reason: 2 }) }),
  );
  expect(JSON.stringify(mocks.record.mock.calls)).not.toContain(item.fileName);
});
