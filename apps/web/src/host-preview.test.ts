// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const state = vi.hoisted(() => ({
  openHostPreview: vi.fn(),
  openExternalUrl: vi.fn(),
  inNativeShell: vi.fn(() => false),
}));

vi.mock("./api", () => ({
  api: {
    openHostPreview: state.openHostPreview,
  },
}));

vi.mock("./native-bridge", () => ({
  openExternalUrl: state.openExternalUrl,
  inNativeShell: state.inNativeShell,
}));

import {
  compactLoopbackLabel,
  configureHostPreview,
  type HostPreviewConfig,
  isHostLoopbackUrl,
  normalizeHostPreviewInput,
  openAgentExternalUrl,
  openHostLink,
  registerPaneDaemon,
} from "./host-preview";

let cleanupConfig: (() => void) | null = null;
let cleanupPane: (() => void) | null = null;

/** A shell without browser Panes whose links open where the setting's default says. */
function configure(config: Partial<HostPreviewConfig>) {
  cleanupConfig = configureHostPreview({
    previewEnabled: () => true,
    browserPanes: () => false,
    linkTarget: () => "pane",
    localDaemonId: () => null,
    fileManager: () => null,
    openPane: () => false,
    openWebPane: () => false,
    onError: () => {},
    ...config,
  });
}

beforeEach(() => {
  window.localStorage.clear();
  state.openHostPreview.mockReset();
  state.openExternalUrl.mockReset().mockResolvedValue(undefined);
  state.inNativeShell.mockReturnValue(false);
});

afterEach(() => {
  cleanupPane?.();
  cleanupPane = null;
  cleanupConfig?.();
  cleanupConfig = null;
  vi.restoreAllMocks();
});

describe("host preview URL helpers", () => {
  test("recognizes only plain HTTP loopback URLs without credentials", () => {
    expect(isHostLoopbackUrl("http://localhost:5173")).toBe(true);
    expect(isHostLoopbackUrl("http://127.0.0.1:3000/api?x=1")).toBe(true);
    expect(isHostLoopbackUrl("http://[::1]:8080/")).toBe(true);
    expect(isHostLoopbackUrl("http://localhost")).toBe(true);

    expect(isHostLoopbackUrl("https://localhost:5173")).toBe(false);
    expect(isHostLoopbackUrl("http://example.com:5173")).toBe(false);
    expect(isHostLoopbackUrl("http://user:pass@localhost:5173")).toBe(false);
    expect(isHostLoopbackUrl("javascript:alert(1)")).toBe(false);
  });

  test("normalizes port-only, host:port, and full loopback inputs", () => {
    expect(normalizeHostPreviewInput("5173")).toBe("http://localhost:5173/");
    expect(normalizeHostPreviewInput(":3000/app")).toBe("http://localhost:3000/app");
    expect(normalizeHostPreviewInput("localhost:8080/docs?a=1")).toBe(
      "http://localhost:8080/docs?a=1",
    );
    expect(normalizeHostPreviewInput("127.0.0.1:4000")).toBe("http://127.0.0.1:4000/");
    expect(normalizeHostPreviewInput("http://[::1]:9000/test")).toBe("http://[::1]:9000/test");

    expect(normalizeHostPreviewInput("")).toBeNull();
    expect(normalizeHostPreviewInput("0")).toBeNull();
    expect(normalizeHostPreviewInput("example.com:3000")).toBeNull();
    expect(normalizeHostPreviewInput("https://localhost:3000")).toBeNull();
  });

  test("formats recent labels concisely", () => {
    expect(compactLoopbackLabel("http://localhost:5173/")).toBe("localhost:5173");
    expect(compactLoopbackLabel("http://localhost:5173/app?tab=1")).toBe(
      "localhost:5173/app?tab=1",
    );
  });
});

describe("host link routing", () => {
  test("routes remote loopback links to the preview API using a pre-opened browser tab", async () => {
    const replace = vi.fn();
    const close = vi.fn();
    vi.spyOn(window, "open").mockReturnValue({
      closed: false,
      location: { replace },
      close,
    } as unknown as Window);
    state.openHostPreview.mockResolvedValue({
      id: "s1",
      url: "https://b-1.preview.example.com/_stoa/open#secret",
      origin: "https://b-1.preview.example.com",
      address: "http://localhost:5173/",
    });
    configure({
      previewEnabled: () => true,
      openPane: () => false,
    });

    await openHostLink("remote-host", "http://localhost:5173/");

    expect(window.open).toHaveBeenCalledWith("about:blank", "_blank");
    expect(state.openHostPreview).toHaveBeenCalledWith("remote-host", "http://localhost:5173/");
    expect(replace).toHaveBeenCalledWith("https://b-1.preview.example.com/_stoa/open#secret");
    expect(state.openExternalUrl).not.toHaveBeenCalled();
  });

  test("opens native shell previews via openExternalUrl without blank placeholder tabs", async () => {
    state.inNativeShell.mockReturnValue(true);
    const openSpy = vi.spyOn(window, "open");
    state.openHostPreview.mockResolvedValue({
      id: "s1",
      url: "https://b-1.preview.example.com/_stoa/open#secret",
      origin: "https://b-1.preview.example.com",
      address: "http://localhost:3000/",
    });
    configure({
      previewEnabled: () => true,
      openPane: () => false,
    });

    await openHostLink("remote-host", "http://localhost:3000/");

    expect(openSpy).not.toHaveBeenCalled();
    expect(state.openExternalUrl).toHaveBeenCalledWith(
      "https://b-1.preview.example.com/_stoa/open#secret",
    );
  });

  test("closes placeholder tab and reports error when preview creation fails", async () => {
    const close = vi.fn();
    const onError = vi.fn();
    vi.spyOn(window, "open").mockReturnValue({
      closed: false,
      location: { replace: vi.fn() },
      close,
    } as unknown as Window);
    state.openHostPreview.mockRejectedValue(new Error("Host 오프라인"));
    configure({
      previewEnabled: () => true,
      openPane: () => false,
      onError,
    });

    await openHostLink("remote-host", "http://localhost:5173/");

    expect(close).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test("opens the originating Host in a Pane, even on that same Host", async () => {
    const openPane = vi.fn(() => true);
    configure({ previewEnabled: () => true, openPane });

    await openHostLink("local-host", "http://localhost:5173/", "p1");
    await openHostLink("remote-host", "https://example.com/docs", "p2");

    expect(openPane).toHaveBeenCalledExactlyOnceWith("local-host", "p1", "http://localhost:5173/");
    expect(state.openHostPreview).not.toHaveBeenCalled();
    expect(state.openExternalUrl).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
  });

  test("the device's setting or the person's choice sends links outside", async () => {
    const openPane = vi.fn(() => true);
    const openWebPane = vi.fn(() => true);
    const target = { current: "external" as "pane" | "external" };
    configure({
      browserPanes: () => true,
      linkTarget: () => target.current,
      localDaemonId: () => "local-host",
      openPane,
      openWebPane,
    });

    await openHostLink("remote-host", "https://example.com/docs", "p1");
    await openHostLink("local-host", "http://localhost:5173/app?x=1", "p1");
    await openHostLink("remote-host", "http://localhost:3000/", "p1");

    expect(openPane).not.toHaveBeenCalled();
    expect(openWebPane).not.toHaveBeenCalled();
    // This computer's own Host opens at its own address; another Host's goes through its gateway.
    expect(state.openExternalUrl.mock.calls).toEqual([
      ["https://example.com/docs"],
      ["http://localhost:5173/app?x=1"],
    ]);
    expect(state.openHostPreview).toHaveBeenCalledExactlyOnceWith(
      "remote-host",
      "http://localhost:3000/",
    );

    await openHostLink("remote-host", "https://example.com/docs", "p1", "pane");
    await openHostLink("local-host", "http://localhost:5173/", "p1", "pane");
    expect(openWebPane).toHaveBeenCalledExactlyOnceWith(
      "remote-host",
      "p1",
      "https://example.com/docs",
    );
    expect(openPane).toHaveBeenCalledExactlyOnceWith("local-host", "p1", "http://localhost:5173/");

    target.current = "pane";
    state.openExternalUrl.mockClear();
    await openHostLink("remote-host", "https://example.com/other", "p1", "external");
    expect(state.openExternalUrl).toHaveBeenCalledExactlyOnceWith("https://example.com/other");
    expect(openWebPane).toHaveBeenCalledTimes(1);
  });

  test("a native shell can open public links from a Pane without a preview gateway", async () => {
    const openWebPane = vi.fn(() => true);
    configure({
      previewEnabled: () => false,
      openPane: () => false,
      openWebPane,
    });

    await openHostLink("remote-host", "https://example.com/docs", "p1");

    expect(openWebPane).toHaveBeenCalledExactlyOnceWith(
      "remote-host",
      "p1",
      "https://example.com/docs",
    );
    expect(state.openHostPreview).not.toHaveBeenCalled();
    expect(state.openExternalUrl).not.toHaveBeenCalled();
  });

  test("a missing gateway or HTTPS loopback never opens the device's own port", async () => {
    const onError = vi.fn();
    configure({
      previewEnabled: () => false,
      openPane: () => false,
      onError,
    });
    await openHostLink("remote-host", "http://localhost:5173/");
    await openHostLink("remote-host", "https://localhost:5173/");
    expect(state.openHostPreview).not.toHaveBeenCalled();
    expect(state.openExternalUrl).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(2);
  });

  test("resolves Agent Pane serverId to its Host daemon", async () => {
    state.inNativeShell.mockReturnValue(true);
    state.openHostPreview.mockResolvedValue({
      id: "s2",
      url: "https://b-2.preview.example.com/_stoa/open#tok",
      origin: "https://b-2.preview.example.com",
      address: "http://127.0.0.1:4173/",
    });
    configure({
      previewEnabled: () => true,
      openPane: () => false,
    });
    cleanupPane = registerPaneDaemon("stoa:pane-1", () => "remote-host", "pane-1");

    await openAgentExternalUrl("http://127.0.0.1:4173/", "stoa:pane-1");
    expect(state.openHostPreview).toHaveBeenCalledWith("remote-host", "http://127.0.0.1:4173/");

    // Unregistered panes (such as guest share pages) never call Host preview.
    await openAgentExternalUrl("http://127.0.0.1:4173/", "stoa:guest-pane");
    expect(state.openHostPreview).toHaveBeenCalledTimes(1);
    expect(state.openExternalUrl).toHaveBeenCalledWith("http://127.0.0.1:4173/");
  });
});
