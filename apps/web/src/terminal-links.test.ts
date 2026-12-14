// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  openExternalUrl: vi.fn(async (_url: string) => {}),
  openHostFile: vi.fn(async (_request: { path: string; reveal: boolean }) => "opened"),
}));
vi.mock("./native-bridge", () => ({
  openExternalUrl: bridge.openExternalUrl,
  openHostFile: bridge.openHostFile,
  inNativeShell: () => true,
}));

import { configureHostPreview } from "./host-preview";
import { openTerminalLink } from "./terminal-links";

afterEach(() => vi.clearAllMocks());

test("a Terminal hyperlink opens web, mail and this computer's files, and nothing else", async () => {
  const errors: unknown[] = [];
  const stop = configureHostPreview({
    previewEnabled: () => true,
    browserPanes: () => false,
    linkTarget: () => "pane",
    localDaemonId: () => "here",
    fileManager: (daemonId) => (daemonId === "here" ? "Finder" : null),
    openPane: () => false,
    openWebPane: () => false,
    onError: (reason) => errors.push(reason),
  });
  try {
    openTerminalLink("here", "https://example.com/a", "p1");
    openTerminalLink("here", "mailto:a@b.test", "p1");
    openTerminalLink("here", "file://mac.local/Users/me/report%20one.pdf", "p1");
    openTerminalLink("here", "javascript:alert(1)", "p1");
    openTerminalLink("here", "vscode://file/x", "p1");
    openTerminalLink("elsewhere", "file:///srv/data.csv", "p1");
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(bridge.openExternalUrl.mock.calls).toEqual([
      ["https://example.com/a"],
      ["mailto:a@b.test"],
    ]);
    expect(bridge.openHostFile.mock.calls).toEqual([
      [{ path: "/Users/me/report one.pdf", reveal: false }],
    ]);
    expect(String(errors[0])).toContain("다른 컴퓨터에 있는 Host의 파일");
  } finally {
    stop();
  }
});
