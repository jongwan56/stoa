// @vitest-environment jsdom
import { mount, signal } from "@stoa/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { WorkFilePreview } from "@/agent";
import { rememberPreview } from "../e2e/preview";
import { MEDIA_AUTO_LOAD_BYTES, MEDIA_MAX_BYTES } from "../media-file";
import { MediaFilePreview } from "./media-file-preview";

let unmount = () => {};
let container: HTMLDivElement;

function renderPreview(props: Parameters<typeof MediaFilePreview>[0]) {
  container = document.createElement("div");
  document.body.append(container);
  unmount = mount(() => MediaFilePreview(props), container);
}

afterEach(() => {
  unmount();
  container?.remove();
  vi.restoreAllMocks();
});

describe("MediaFilePreview", () => {
  test("auto-loads small audio files, updates progress, handles codec errors and releases on unmount", async () => {
    const release = vi.fn();
    const onDownload = vi.fn();
    let finish!: () => void;
    const loadMedia = vi.fn(async ({ onProgress }) => {
      onProgress?.({ loadedBytes: 512, totalBytes: 1024 });
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { url: "blob:audio-1", storage: "opfs" as const, release };
    });

    const url = "https://stoa.test/api/daemons/h/downloads/audio-1";
    const file = signal<WorkFilePreview>({
      path: "/work/song.mp3",
      mimeType: "audio/mpeg",
      size: 1024,
      modifiedAt: "2026-12-12T00:00:00Z",
      revision: "1",
    });

    renderPreview({
      file,
      media: { kind: "audio", mimeType: "audio/mpeg" },
      getUrl: async () => {
        rememberPreview(url, {
          sessionId: "audio-1",
          previewKey: "key",
          size: 1024,
          mimeType: "audio/mpeg",
        });
        return url;
      },
      onDownload,
      loadMedia,
    });

    await vi.waitFor(() =>
      expect(container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe(
        "50",
      ),
    );
    finish();

    await vi.waitFor(() =>
      expect(
        container.querySelector<HTMLAudioElement>('[data-testid="audio-file-preview"]')?.src,
      ).toBe("blob:audio-1"),
    );

    // Trigger browser codec error -> shows fallback, download button and encryption disclosure.
    container
      .querySelector('[data-testid="audio-file-preview"]')
      ?.dispatchEvent(new Event("error"));
    await vi.waitFor(() =>
      expect(container.textContent).toContain("이 브라우저에서 재생할 수 없는 코덱"),
    );
    expect(container.textContent).toContain("파일은 서버를 거쳐 암호화 없이 전달됩니다.");
    container.querySelector("button")?.click();
    expect(onDownload).toHaveBeenCalledOnce();

    unmount();
    expect(release).toHaveBeenCalledOnce();
  });

  test("waits for confirmation on files over 20 MiB and supports cancel and retry", async () => {
    const release = vi.fn();
    const url = "https://stoa.test/api/daemons/h/downloads/video-1";
    let failFirst = true;
    const loadMedia = vi.fn(async () => {
      if (failFirst) {
        failFirst = false;
        throw new Error("Host offline");
      }
      return { url: "blob:video-1", storage: "opfs" as const, release };
    });

    const size = MEDIA_AUTO_LOAD_BYTES + 1024 * 1024;
    const file = signal<WorkFilePreview>({
      path: "/work/demo.mp4",
      mimeType: "video/mp4",
      size,
      modifiedAt: "2026-12-12T00:00:00Z",
      revision: "1",
    });

    renderPreview({
      file,
      media: { kind: "video", mimeType: "video/mp4" },
      getUrl: async () => {
        rememberPreview(url, {
          sessionId: "video-1",
          previewKey: "key",
          size,
          mimeType: "video/mp4",
        });
        return url;
      },
      onDownload: vi.fn(),
      loadMedia,
    });

    expect(loadMedia).not.toHaveBeenCalled();
    expect(container.textContent).toContain("파일은 서버를 거쳐 암호화 없이 전달됩니다.");
    const playButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("불러와서 재생"),
    );
    playButton?.click();

    await vi.waitFor(() => expect(container.textContent).toContain("Host offline"));
    expect(container.textContent).toContain("파일은 서버를 거쳐 암호화 없이 전달됩니다.");
    const retryButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("다시 시도"),
    );
    retryButton?.click();

    await vi.waitFor(() =>
      expect(
        container.querySelector<HTMLVideoElement>('[data-testid="video-file-preview"]')?.src,
      ).toBe("blob:video-1"),
    );
  });

  test("offers download directly for files larger than 500 MiB", () => {
    const onDownload = vi.fn();
    const getUrl = vi.fn();
    const file = signal<WorkFilePreview>({
      path: "/work/movie.mp4",
      mimeType: "video/mp4",
      size: MEDIA_MAX_BYTES + 1,
      modifiedAt: "2026-12-12T00:00:00Z",
      revision: "1",
    });

    renderPreview({
      file,
      media: { kind: "video", mimeType: "video/mp4" },
      getUrl,
      onDownload,
    });

    expect(getUrl).not.toHaveBeenCalled();
    expect(container.textContent).toContain("500 MB가 넘는 미디어 파일은 바로 재생할 수 없습니다");
    expect(container.textContent).toContain("파일은 서버를 거쳐 암호화 없이 전달됩니다.");
    container.querySelector("button")?.click();
    expect(onDownload).toHaveBeenCalledOnce();
  });

  test("pauses for confirmation when a file grows past 20 MiB before its sealed session is created", async () => {
    const loadMedia = vi.fn();
    const grownSize = MEDIA_AUTO_LOAD_BYTES + 10 * 1024 * 1024;
    const url = "https://stoa.test/api/daemons/h/downloads/grown-1";
    const file = signal<WorkFilePreview>({
      path: "/work/recording.mp4",
      mimeType: "video/mp4",
      size: 10 * 1024 * 1024,
      modifiedAt: "2026-12-12T00:00:00Z",
      revision: "1",
    });

    renderPreview({
      file,
      media: { kind: "video", mimeType: "video/mp4" },
      getUrl: async () => {
        rememberPreview(url, {
          sessionId: "grown-1",
          previewKey: "key",
          size: grownSize,
          mimeType: "video/mp4",
        });
        return url;
      },
      onDownload: vi.fn(),
      loadMedia,
    });

    await vi.waitFor(() => expect(container.textContent).toContain("불러와서 재생"));
    expect(loadMedia).not.toHaveBeenCalled();
    expect(container.textContent).toContain("30.0 MB");
  });

  test("streams directly from local disk on same-machine Desktop bypassing prompt and 500 MiB cap", async () => {
    const releaseFirst = vi.fn();
    const releaseSecond = vi.fn();
    const getUrl = vi.fn();
    const loadMedia = vi.fn();
    let calls = 0;
    const openLocalMedia = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? { url: "stoa-media://localhost/tok-1", release: releaseFirst }
        : { url: "stoa-media://localhost/tok-2", release: releaseSecond };
    });

    const file = signal<WorkFilePreview>({
      path: "/work/large-movie.mp4",
      mimeType: "video/mp4",
      size: MEDIA_MAX_BYTES * 3,
      modifiedAt: "2026-12-13T00:00:00Z",
      revision: "1",
    });

    renderPreview({
      file,
      media: { kind: "video", mimeType: "video/mp4" },
      getUrl,
      openLocalMedia,
      onDownload: vi.fn(),
      loadMedia,
    });

    await vi.waitFor(() => {
      const video = container.querySelector<HTMLVideoElement>('[data-testid="video-file-preview"]');
      expect(video?.src).toBe("stoa-media://localhost/tok-1");
      expect(video?.preload).toBe("metadata");
    });
    const firstVideo = container.querySelector<HTMLVideoElement>(
      '[data-testid="video-file-preview"]',
    );
    expect(firstVideo?.src).toBe("stoa-media://localhost/tok-1");
    expect(firstVideo?.preload).toBe("metadata");
    expect(getUrl).not.toHaveBeenCalled();
    expect(loadMedia).not.toHaveBeenCalled();

    // Revision update releases the previous handle and opens a fresh one.
    file.set({ ...file(), revision: "2" });
    await vi.waitFor(() =>
      expect(
        container.querySelector<HTMLVideoElement>('[data-testid="video-file-preview"]')?.src,
      ).toBe("stoa-media://localhost/tok-2"),
    );
    expect(releaseFirst).toHaveBeenCalledOnce();

    // A delayed error from the detached revision-1 element must not clobber revision 2.
    firstVideo?.dispatchEvent(new Event("error"));
    expect(
      container.querySelector<HTMLVideoElement>('[data-testid="video-file-preview"]')?.src,
    ).toBe("stoa-media://localhost/tok-2");
    expect(releaseSecond).not.toHaveBeenCalled();

    // A genuine playback error on the active element releases its handle immediately.
    container
      .querySelector<HTMLVideoElement>('[data-testid="video-file-preview"]')
      ?.dispatchEvent(new Event("error"));
    await vi.waitFor(() =>
      expect(container.textContent).toContain("이 브라우저에서 재생할 수 없는 코덱"),
    );
    expect(releaseSecond).toHaveBeenCalledOnce();

    unmount();
    expect(releaseSecond).toHaveBeenCalledOnce();
  });

  test("surfaces local media open errors loudly and retries locally instead of downloading remotely", async () => {
    const getUrl = vi.fn();
    const release = vi.fn();
    let fail = true;
    const openLocalMedia = vi.fn(async () => {
      if (fail) {
        fail = false;
        throw new Error("Couldn't find the file.");
      }
      return { url: "stoa-media://localhost/tok-retry", release };
    });

    const file = signal<WorkFilePreview>({
      path: "/work/clip.mp4",
      mimeType: "video/mp4",
      size: 100 * 1024 * 1024,
      modifiedAt: "2026-12-13T00:00:00Z",
      revision: "1",
    });

    renderPreview({
      file,
      media: { kind: "video", mimeType: "video/mp4" },
      getUrl,
      openLocalMedia,
      onDownload: vi.fn(),
    });

    await vi.waitFor(() => expect(container.textContent).toContain("Couldn't find the file."));
    expect(getUrl).not.toHaveBeenCalled();

    const retryButton = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("다시 시도"),
    );
    retryButton?.click();

    await vi.waitFor(() =>
      expect(
        container.querySelector<HTMLVideoElement>('[data-testid="video-file-preview"]')?.src,
      ).toBe("stoa-media://localhost/tok-retry"),
    );
    expect(getUrl).not.toHaveBeenCalled();
  });
});
