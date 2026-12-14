import { beforeEach, expect, it, vi } from "vitest";
import { createDownloadObserver, downloadState } from "./android-downloads";
import type { AndroidDownload } from "./native-bridge";
import { recordTelemetry } from "./telemetry";
vi.mock("./native-bridge", () => ({ androidDownloads: vi.fn() }));
vi.mock("./telemetry", () => ({ recordTelemetry: vi.fn() }));
const item: AndroidDownload = {
  id: "23",
  url: "https://stoa.example.com/api/daemons/00000000-0000-0000-0000-000000000000/downloads/00000000-0000-0000-0000-000000000001",
  fileName: "private.apk",
  createdAt: 1000,
  status: 1,
  reason: 0,
  bytes: 0,
  total: 120800000,
};
beforeEach(() => vi.clearAllMocks());
it("distinguishes queueing, waiting reasons, transfer, completion and failure", () => {
  expect(downloadState(item)).toContain("시작 대기");
  expect(downloadState({ ...item, status: 2 })).toContain("시작 대기");
  expect(downloadState({ ...item, status: 2, bytes: 60400000 })).toContain("50%");
  expect(downloadState({ ...item, status: 4, reason: 1 })).toContain("재시도");
  expect(downloadState({ ...item, status: 4, reason: 2 })).toContain("네트워크 연결 대기");
  expect(downloadState({ ...item, status: 4, reason: 3 })).toContain("Wi-Fi");
  expect(downloadState({ ...item, status: 8 })).toBe("저장 완료");
  expect(downloadState({ ...item, status: 16, reason: 503 })).toContain("503");
});
it("records stalled transfers once, rearms on progress, and never records filenames or URLs", () => {
  const observe = createDownloadObserver();
  observe([item], 1000);
  observe([item], 31000);
  observe([item], 34000);
  expect(vi.mocked(recordTelemetry).mock.calls.map(([name]) => name)).toEqual([
    "download.state",
    "download.delayed",
  ]);
  observe([{ ...item, status: 2, bytes: 100 }], 35000);
  observe([{ ...item, status: 2, bytes: 100 }], 65000);
  observe([{ ...item, status: 16, reason: 503 }], 66000);
  expect(vi.mocked(recordTelemetry).mock.calls.map(([name]) => name)).toEqual([
    "download.state",
    "download.delayed",
    "download.state",
    "download.delayed",
    "download.state",
  ]);
  const events = JSON.stringify(vi.mocked(recordTelemetry).mock.calls);
  expect(events).not.toContain(item.fileName);
  expect(events).not.toContain("https:");
  expect(events).toContain("downloadSession");
});
