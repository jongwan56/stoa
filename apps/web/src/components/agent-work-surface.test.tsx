// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { type Child, mount } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { WorkFilePreview } from "@/agent";
import { createPaneCommandQueue, PaneCommandQueue } from "../agent-pane-commands";
import type { WorkCommand } from "../agent-work-connection";
import { AgentWorkSurface } from "./agent-work-surface";

type UploadTransport = {
  uploadFile(input: { fileName: string; mimeType: string; blob: Blob }): Promise<unknown>;
};
const state = vi.hoisted(() => ({
  transport: null as UploadTransport | null,
  commands: [] as WorkCommand[],
  file: null as WorkFilePreview | null,
  previewUrl: null as (() => Promise<string>) | null,
  token: vi.fn(),
  download: vi.fn(),
  calls: [] as { method: string; args: unknown[] }[],
  launchFailed: null as string | null,
  message: null as ((message: unknown) => void) | null,
  connected: null as ((ready: boolean) => void) | null,
  launchStatusError: null as string | null,
}));

// The work surface's own upload path; the screen is not under test here.
vi.mock("@/agent", () => ({
  ConversationController: class {
    client = { requestDownloadToken: state.token };
    downloadFile = state.download;
    connect(transport: UploadTransport) {
      state.transport = transport;
    }
    setCwd() {}
    setWorkspaceConnected() {}
    setWorkspaceFeatures() {}
    setLocalHost() {}
    deliverWorkspaceMessage() {}
    dispose() {}
  },
  // The file Pane hands the file's latest version to the preview the surface makes.
  WorkScreen: ({
    renderUnsupportedFile,
  }: {
    renderUnsupportedFile(file: () => WorkFilePreview): unknown;
  }) => {
    const file = state.file;
    if (!file) return null;
    const host = document.createElement("div");
    mount(renderUnsupportedFile(() => file) as Child, host);
    return host;
  },
}));
vi.mock("./pdf-file-preview", () => ({
  default: (props: {
    file: () => WorkFilePreview;
    getUrl: () => (path: string) => Promise<string>;
  }) => {
    state.previewUrl = () => props.getUrl()(props.file().path);
    return null;
  },
}));
vi.mock("../agent-work-connection", () => ({
  AgentWorkConnection: class {
    constructor(
      private readonly options: {
        connected(ready: boolean): void;
        message(message: unknown): void;
      },
    ) {
      state.message = options.message;
      state.connected = options.connected;
    }
    start() {
      this.options.connected(true);
    }
    async whenReady() {}
    close() {}
    async call(method: string, args: unknown[]) {
      state.calls.push({ method, args });
      if (method === "launchStatus") {
        if (state.launchStatusError) throw new Error(state.launchStatusError);
        return { failed: state.launchFailed };
      }
      return {
        sessionId: "preview-session",
        fileName: "report.pdf",
        size: 100,
        previewKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        mimeType: "application/pdf",
      };
    }
    async command(command: WorkCommand) {
      state.commands.push(command);
      if (command.type !== "uploadComplete") return undefined;
      const start = state.commands.find((item) => item.type === "uploadStart");
      return start?.type === "uploadStart" ? start.attachment : undefined;
    }
  },
}));
vi.mock("../host-files", () => ({
  installLocalFileOpener: async () => {},
  startHostDownload: vi.fn(),
  hostDownloadUrl: (host: string, session: string) =>
    `https://stoa.test/api/daemons/${host}/downloads/${session}`,
}));
const nativeBridge = vi.hoisted(() => ({
  desktopShell: false,
  localPreview: false,
  openLocalHostMedia: vi.fn(),
  readLocalHostMediaRange: vi.fn(),
  closeLocalHostMedia: vi.fn(async () => {}),
}));
vi.mock("../native-bridge", () => ({
  canOpenHostFiles: async () => false,
  canStreamLocalHostMedia: async () => nativeBridge.localPreview,
  canStreamLocalHostPreview: async () => nativeBridge.localPreview,
  hasLocalPreviewForDaemon: () => nativeBridge.desktopShell && nativeBridge.localPreview,
  isDesktopShell: () => nativeBridge.desktopShell,
  LOCAL_IMAGE_MAX_BYTES: 64 * 1024 * 1024,
  openHostFile: vi.fn(),
  openLocalHostMedia: nativeBridge.openLocalHostMedia,
  readLocalHostMediaRange: nativeBridge.readLocalHostMediaRange,
  closeLocalHostMedia: nativeBridge.closeLocalHostMedia,
}));

let container: HTMLDivElement;
let unmount = () => {};
const render = (view: Child) => {
  unmount = mount(
    <PaneCommandQueue.Provider value={paneCommands}>{view}</PaneCommandQueue.Provider>,
    container,
  );
};
const paneCommands = createPaneCommandQueue(() => true);
beforeEach(() => {
  paneCommands.clear();
  // jsdom's Blob cannot be read back for hashing.
  vi.stubGlobal("Blob", NodeBlob);
  state.transport = null;
  state.commands = [];
  state.file = null;
  state.previewUrl = null;
  state.calls = [];
  state.launchFailed = null;
  state.message = null;
  state.connected = null;
  state.launchStatusError = null;
  state.download.mockReset().mockResolvedValue(undefined);
  state.token.mockReset().mockResolvedValue({ token: "one-use-token", error: null });
  nativeBridge.desktopShell = false;
  nativeBridge.localPreview = false;
  nativeBridge.openLocalHostMedia.mockReset();
  nativeBridge.readLocalHostMediaRange.mockReset();
  nativeBridge.closeLocalHostMedia.mockReset().mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
});

test.each([
  { cwd: "/repo", path: "/repo/한글 보고서.PDF", scope: "/repo" },
  { cwd: "/repo", path: "/exports/한글 보고서.PDF", scope: "/" },
])(
  "a PDF preview opens an authenticated range URL using the file scope ($path)",
  async ({ cwd, path, scope }) => {
    state.file = {
      path,
      mimeType: "application/octet-stream",
      size: 100,
      modifiedAt: "now",
    };
    render(
      <AgentWorkSurface
        paneId="pdf-pane"
        daemonId="host"
        provider="codex"
        cwd={cwd}
        target={{ kind: "file", path }}
        onOpen={async () => {}}
      />,
    );
    await vi.waitFor(() => expect(state.previewUrl).not.toBeNull());
    expect(await state.previewUrl?.()).toBe(
      "https://stoa.test/api/daemons/host/downloads/preview-session",
    );
    expect(state.token).toHaveBeenCalledWith(scope, path, true);
    expect(state.calls).toEqual([{ method: "fileDownload", args: ["one-use-token"] }]);
    state.token.mockResolvedValueOnce({ token: null, error: "File not found" });
    await expect(state.previewUrl?.()).rejects.toThrow("File not found");
    expect(state.calls).toHaveLength(1);
  },
);

test.each([
  { cwd: "/repo", path: "images/mark.png", scope: "/repo" },
  { cwd: "/repo", path: "/exports/mark.png", scope: "/" },
  { cwd: "/repo", path: "~/exports/mark.png", scope: "~" },
  { cwd: "C:/repo", path: "D:/exports/mark.png", scope: "D:/" },
])("the file header downloads $path from its preview scope", async ({ cwd, path, scope }) => {
  render(
    <AgentWorkSurface
      paneId="image-pane"
      daemonId="host"
      provider="codex"
      cwd={cwd}
      target={{ kind: "file", path }}
      onOpen={async () => {}}
    />,
  );
  paneCommands.request("image-pane", "download");
  await vi.waitFor(() => expect(state.download).toHaveBeenCalled());
  expect(state.download.mock.calls.map(([cwd, path]) => ({ cwd, path }))).toEqual([
    { cwd: scope, path },
  ]);
});

test("other unsupported binaries keep the Host's own fallback", async () => {
  state.file = {
    path: "/repo/archive.zip",
    mimeType: "application/zip",
    size: 100,
    modifiedAt: "now",
  };
  render(
    <AgentWorkSurface
      paneId="zip-pane"
      daemonId="host"
      provider="codex"
      cwd="/repo"
      target={{ kind: "file", path: "/repo/archive.zip" }}
      onOpen={async () => {}}
    />,
  );
  expect(state.previewUrl).toBeNull();
  expect(state.token).not.toHaveBeenCalled();
});

test("playable video and audio files mount MediaFilePreview through the sealed preview path", async () => {
  state.file = {
    path: "/repo/demo.mp4",
    mimeType: "video/mp4",
    size: 30 * 1024 * 1024,
    modifiedAt: "now",
  };
  render(
    <AgentWorkSurface
      paneId="media-pane"
      daemonId="host"
      provider="codex"
      cwd="/repo"
      target={{ kind: "file", path: "/repo/demo.mp4" }}
      onOpen={async () => {}}
    />,
  );
  await vi.waitFor(() =>
    expect(container.querySelector('[data-testid="media-file-preview"]')).not.toBeNull(),
  );
  // Over 20 MiB waits for user confirmation instead of immediately issuing a download token.
  expect(container.textContent).toContain("불러와서 재생");
  expect(state.token).not.toHaveBeenCalled();
});

test("same-machine Desktop streams local images (including generic-MIME AVIF) directly and guards images over 64 MiB", async () => {
  nativeBridge.desktopShell = true;
  nativeBridge.localPreview = true;
  nativeBridge.openLocalHostMedia.mockResolvedValueOnce({
    token: "img-tok-1",
    url: "stoa-media://localhost/img-tok-1",
    size: 4096,
  });
  state.file = {
    path: "/repo/shot.avif",
    mimeType: "application/octet-stream",
    size: 4096,
    modifiedAt: "now",
  };
  render(
    <AgentWorkSurface
      paneId="local-img-pane"
      daemonId="host"
      provider="codex"
      cwd="/repo"
      target={{ kind: "file", path: "/repo/shot.avif" }}
      onOpen={async () => {}}
    />,
  );
  await vi.waitFor(() => expect(nativeBridge.openLocalHostMedia).toHaveBeenCalledOnce());
  expect(nativeBridge.openLocalHostMedia).toHaveBeenCalledWith({
    cwd: "/repo",
    path: "/repo/shot.avif",
  });
  expect(state.token).not.toHaveBeenCalled();
  unmount();
  expect(nativeBridge.closeLocalHostMedia).toHaveBeenCalledWith("img-tok-1");

  // An image over 64 MiB releases its handle immediately and shows an explicit size-limit notice.
  nativeBridge.openLocalHostMedia.mockReset().mockResolvedValueOnce({
    token: "img-tok-big",
    url: "stoa-media://localhost/img-tok-big",
    size: 64 * 1024 * 1024 + 1,
  });
  nativeBridge.closeLocalHostMedia.mockReset().mockResolvedValue(undefined);
  state.file = {
    path: "/repo/huge.png",
    mimeType: "image/png",
    size: 64 * 1024 * 1024 + 1,
    modifiedAt: "now",
  };
  render(
    <AgentWorkSurface
      paneId="local-huge-img-pane"
      daemonId="host"
      provider="codex"
      cwd="/repo"
      target={{ kind: "file", path: "/repo/huge.png" }}
      onOpen={async () => {}}
    />,
  );
  await vi.waitFor(() => expect(container.textContent).toContain("64 MB"));
  expect(nativeBridge.closeLocalHostMedia).toHaveBeenCalledWith("img-tok-big");
});
afterEach(() => {
  unmount();
  container.remove();
  vi.unstubAllGlobals();
});

test("a Draft Pane upload reports the same NFC name and generic type as an Agent Pane upload", async () => {
  render(
    <AgentWorkSurface
      paneId="00000000-0000-7000-8000-000000000001"
      daemonId="00000000-0000-7000-8000-000000000002"
      provider="codex"
      cwd="/repo"
      target={{ kind: "draft", draftId: "draft", attachments: [] }}
      onOpen={async () => {}}
    />,
  );
  const fileName = "분기 보고서.xlsx".normalize("NFD");
  await state.transport?.uploadFile({
    fileName,
    mimeType: "",
    blob: new Blob([new Uint8Array([1, 2])]),
  });
  const start = state.commands.find((command) => command.type === "uploadStart");
  expect(start?.type === "uploadStart" ? start.attachment : null).toMatchObject({
    name: fileName.normalize("NFC"),
    mime: "application/octet-stream",
    size: 2,
  });
  expect(state.commands.map((command) => command.type)).toEqual([
    "uploadStart",
    "uploadChunk",
    "uploadComplete",
  ]);
});

test("a typed agent command's Pane shows its agent starting, then why it did not start", async () => {
  const launching = () => (
    <AgentWorkSurface
      paneId="00000000-0000-7000-8000-000000000001"
      daemonId="00000000-0000-7000-8000-000000000002"
      provider="antigravity"
      cwd="/repo"
      target={{ kind: "draft", draftId: "draft", attachments: [], newAgent: true, launching: true }}
      onOpen={async () => {}}
    />
  );
  render(launching());
  await vi.waitFor(() => expect(state.calls.map((call) => call.method)).toContain("launchStatus"));
  expect(container.querySelector("[role=status][aria-label$='시작 중']")).not.toBeNull();
  expect(container.querySelector("[role=alert]")).toBeNull();
  // The Host tells the attached Pane when the start fails.
  state.message?.({ type: "launch.failed", payload: { message: "agy: not signed in" } });
  await vi.waitFor(() =>
    expect(container.querySelector("[role=alert]")?.textContent).toBe("agy: not signed in"),
  );
  expect(container.querySelector("[role=status][aria-label$='시작 중']")).toBeNull();
  // A reconnect keeps saying why.
  state.connected?.(false);
  state.connected?.(true);
  await Promise.resolve();
  expect(container.querySelector("[role=alert]")?.textContent).toBe("agy: not signed in");

  // A Pane that attaches after the failure learns it from the Host's answer.
  unmount();
  container.replaceChildren();
  state.launchFailed = "Host가 다시 시작해 이 명령을 잊었습니다.";
  render(launching());
  await vi.waitFor(() =>
    expect(container.querySelector("[role=alert]")?.textContent).toBe(state.launchFailed),
  );
  expect(container.querySelector("[role=status][aria-label$='시작 중']")).toBeNull();

  // A Host that cannot answer leaves the draft to its composer instead of starting forever.
  unmount();
  container.replaceChildren();
  state.launchFailed = null;
  state.launchStatusError = "이 Host는 launchStatus 요청을 지원하지 않습니다";
  render(launching());
  await vi.waitFor(() =>
    expect(container.querySelector("[role=alert]")?.textContent).toBe(state.launchStatusError),
  );
  expect(container.querySelector("[role=status][aria-label$='시작 중']")).toBeNull();
});
