// @vitest-environment jsdom

import { type Accessor, mount, signal, untrack } from "@stoa/view";
import { expect, test, vi } from "vitest";
import { type WorkFilePreview, WorkScreen } from "@/agent";
import { createToasts } from "@/agent/shell/toast";
import { isPdfFile } from "./pdf-file";
import { filePreviewFixture } from "./test-support/file-preview-fixture";

test("the Host supplies unsupported-file metadata to the host without reading PDF bytes over the session", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  window.dispatchEvent(new Event("focus"));
  const { controller, requests } = filePreviewFixture();
  const container = document.createElement("div");
  document.body.append(container);
  const preview = vi.fn((file: Accessor<WorkFilePreview>) =>
    isPdfFile(untrack(file)) ? <p>{() => `PDF preview: ${file().path}`}</p> : null,
  );
  const path = signal("한글 보고서.PDF");
  const unmount = mount(
    <WorkScreen
      controller={controller}
      cwd="/fixture"
      target={() => ({ kind: "file", path: path() })}
      toasts={createToasts()}
      renderUnsupportedFile={preview}
    />,
    container,
  );
  const open = async (next: string) => path.set(next);
  try {
    await open("한글 보고서.PDF");
    await vi.waitFor(() =>
      expect(container.textContent).toContain("PDF preview: /fixture/한글 보고서.PDF"),
    );
    expect(preview.mock.calls[0]?.[0]()).toEqual(
      expect.objectContaining({ mimeType: "application/pdf", revision: "fixture-1" }),
    );
    expect(
      requests.filter(
        (request) => request.type === "file_explorer_request" && request.mode === "file",
      ),
    ).toEqual([]);
    await open("archive.zip");
    await vi.waitFor(() => expect(container.textContent).toContain("1.2 KB"));
    expect(container.textContent).not.toContain("PDF preview:");
    preview.mockClear();
    await open("sample.md");
    await vi.waitFor(() => expect(container.textContent).toContain("원본 파일 화면"));
    expect(preview).not.toHaveBeenCalled();
  } finally {
    unmount();
    controller.dispose();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
