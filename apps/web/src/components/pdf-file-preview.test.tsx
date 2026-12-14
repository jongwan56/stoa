// @vitest-environment jsdom
import { mount as mountView, type Signal, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { isPdfFile } from "../pdf-file";
import PdfFilePreview from "./pdf-file-preview";

const state = vi.hoisted(() => ({
  load: vi.fn(),
  page: vi.fn(),
  render: vi.fn(),
  tasks: [] as { destroy: ReturnType<typeof vi.fn> }[],
  resize: () => {},
}));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  GlobalWorkerOptions: {},
  getDocument: state.load,
  PDFDataRangeTransport: class {
    requestDataRange?: (begin: number, end: number) => void;
    abort?: () => void;
    onDataRange = vi.fn();
    constructor(
      readonly length: number,
      readonly initialData: Uint8Array,
    ) {}
  },
}));

let shown: Signal<typeof file> | null = null;
let unmount = () => {};
let container: HTMLDivElement;
const file = {
  path: "/repo/한글 보고서.PDF",
  mimeType: "application/pdf",
  size: 500_000,
  modifiedAt: "2026-11-04T00:00:00Z",
  revision: "v1",
};
const getUrl = vi.fn(async () => "https://stoa.test/api/daemons/host/downloads/session");
const ready = () => container.querySelector('[aria-busy="false"]');
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Runs `fn`, then lets the promises it started settle. */
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
};
const find = <T extends Element>(selector: string) => {
  const element = container.querySelector<T>(selector);
  if (!element) throw new Error(`Missing ${selector}: ${container.textContent}`);
  return element;
};
const click = async (label: string) =>
  act(async () => find<HTMLButtonElement>(`button[aria-label="${label}"]`).click());

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        state.resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(824);
  getUrl.mockReset().mockResolvedValue("https://stoa.test/api/daemons/host/downloads/session");
  state.tasks = [];
  state.render
    .mockReset()
    .mockImplementation(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
  state.page.mockReset().mockImplementation(async () => ({
    getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
    render: state.render,
    cleanup: vi.fn(),
  }));
  state.load.mockReset().mockImplementation(() => {
    const task = {
      promise: Promise.resolve({ numPages: 3, getPage: state.page }),
      destroy: vi.fn(async () => {}),
    };
    state.tasks.push(task);
    return task;
  });
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(() => {
  unmount();
  shown = null;
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
/** Shows `version`; a preview shown before stays and receives the new version. */
const mount = async (version = file) =>
  act(() => {
    if (shown) shown.set(version);
    else {
      const current = signal(version);
      shown = current;
      unmount = mountView(
        <PdfFilePreview fixtureSource file={current} getUrl={() => getUrl} />,
        container,
      );
    }
  });

test("recognizes PDF MIME types and generic-MIME PDF extensions without claiming other binaries", () => {
  expect(isPdfFile(file)).toBe(true);
  expect(isPdfFile({ path: "report.PDF", mimeType: "application/octet-stream" })).toBe(true);
  expect(isPdfFile({ path: "report", mimeType: "Application/PDF; charset=binary" })).toBe(true);
  expect(isPdfFile({ path: "archive.zip", mimeType: "application/zip" })).toBe(false);
});

test("opens an authenticated range source, changes pages, clamps input, zooms and fits after resize", async () => {
  await mount();
  expect(ready()).toBeTruthy();
  expect(getUrl).toHaveBeenCalledWith(file.path);
  expect(state.load).toHaveBeenCalledWith(
    expect.objectContaining({
      url: expect.stringContaining("/downloads/session"),
      withCredentials: true,
      disableStream: true,
      disableAutoFetch: true,
      cMapUrl: expect.stringMatching(/^\/pdfjs\/[\d.]+\/cmaps\/$/),
    }),
  );
  expect(find<HTMLCanvasElement>("canvas").style.width).toBe("800px");
  expect(find<HTMLButtonElement>('[aria-label="이전 페이지"]').disabled).toBe(true);
  await click("다음 페이지");
  expect(state.page).toHaveBeenLastCalledWith(2);
  const input = find<HTMLInputElement>('input[aria-label="PDF 페이지"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "999");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  expect(state.page).toHaveBeenLastCalledWith(3);
  expect(find<HTMLButtonElement>('[aria-label="다음 페이지"]').disabled).toBe(true);
  await click("확대");
  expect(Number.parseFloat(find<HTMLCanvasElement>("canvas").style.width)).toBeGreaterThan(800);
  await click("너비 맞춤");
  expect(find<HTMLCanvasElement>("canvas").style.width).toBe("800px");
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(374);
  await act(async () => state.resize());
  expect(find<HTMLCanvasElement>("canvas").style.width).toBe("350px");
  // The document is reused; turning pages never requests another full file/session.
  expect(getUrl).toHaveBeenCalledTimes(1);
});

test("bounds high-DPI canvas memory and releases the prior document when the Host reports a new version", async () => {
  vi.stubGlobal("devicePixelRatio", 4);
  await mount();
  for (let i = 0; i < 6; i++) await click("확대");
  const canvas = find<HTMLCanvasElement>("canvas");
  expect(canvas.width).toBeLessThanOrEqual(4096);
  expect(canvas.height).toBeLessThanOrEqual(4096);
  expect(canvas.width * canvas.height).toBeLessThanOrEqual(12_000_000);
  const previous = state.tasks[0];
  await mount({ ...file, revision: "v2" });
  expect(previous?.destroy).toHaveBeenCalledOnce();
  expect(getUrl).toHaveBeenCalledTimes(2);
  expect(state.page).toHaveBeenLastCalledWith(1);
});

test("retries with a fresh source after a failed read, and explains encrypted or corrupt PDFs", async () => {
  state.load.mockImplementationOnce(() => ({
    promise: Promise.reject(Object.assign(new Error(), { name: "PasswordException" })),
    destroy: vi.fn(async () => {}),
  }));
  await mount();
  expect(find('[role="alert"]').textContent).toContain("암호로 보호된 PDF");
  await act(async () => find<HTMLButtonElement>('[role="alert"] + button').click());
  expect(ready()).toBeTruthy();
  expect(getUrl).toHaveBeenCalledTimes(2);
  state.load.mockImplementationOnce(() => ({
    promise: Promise.reject(Object.assign(new Error(), { name: "InvalidPDFException" })),
    destroy: vi.fn(async () => {}),
  }));
  await mount({ ...file, revision: "broken" });
  expect(find('[role="alert"]').textContent).toContain("파일이 손상");
});

test("cancels obsolete page rendering without displaying a cancellation as an error", async () => {
  const cancel = vi.fn();
  state.render.mockImplementationOnce(() => ({
    promise: new Promise<void>((_, reject) =>
      cancel.mockImplementation(() => reject(new Error("Rendering cancelled"))),
    ),
    cancel,
  }));
  await mount();
  expect(ready()).toBeNull();
  await click("다음 페이지");
  expect(cancel).toHaveBeenCalledOnce();
  expect(ready()).toBeTruthy();
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

test("closing while a source URL is being prepared does not start a document worker", async () => {
  let resolve!: (value: string) => void;
  getUrl.mockImplementationOnce(
    () =>
      new Promise<string>((done) => {
        resolve = done;
      }),
  );
  await mount();
  await act(() => unmount());
  await act(async () => resolve("https://stoa.test/late"));
  expect(state.load).not.toHaveBeenCalled();
});

test("reads PDF ranges directly from a local Desktop handle without calling getUrl and releases it", async () => {
  const releaseFirst = vi.fn();
  const releaseSecond = vi.fn();
  const readRange = vi.fn(async (begin: number, end: number) =>
    new Uint8Array(end - begin).fill(0x25),
  );
  let opens = 0;
  const openLocalPdf = vi.fn(async () => {
    opens += 1;
    return {
      size: 1024,
      readRange,
      release: opens === 1 ? releaseFirst : releaseSecond,
    };
  });

  const current = signal(file);
  await act(() => {
    unmount = mountView(
      <PdfFilePreview file={current} getUrl={() => getUrl} openLocalPdf={openLocalPdf} />,
      container,
    );
  });

  expect(getUrl).not.toHaveBeenCalled();
  expect(openLocalPdf).toHaveBeenCalledOnce();
  const [{ range }] = state.load.mock.calls[0] as [
    {
      range: {
        length: number;
        requestDataRange: (begin: number, end: number) => void;
        onDataRange: ReturnType<typeof vi.fn>;
      };
    },
  ];
  expect(range.length).toBe(1024);
  await act(() => range.requestDataRange(0, 16));
  expect(readRange).toHaveBeenCalledWith(0, 16, expect.any(AbortSignal));
  expect(range.onDataRange).toHaveBeenCalledWith(0, expect.any(Uint8Array));

  await act(() => current.set({ ...file, revision: "v2" }));
  expect(releaseFirst).toHaveBeenCalledOnce();
  expect(openLocalPdf).toHaveBeenCalledTimes(2);

  await act(() => unmount());
  expect(releaseSecond).toHaveBeenCalledOnce();
});
