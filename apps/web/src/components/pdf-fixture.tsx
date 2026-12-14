import { type Accessor, type Child, onCleanup, signal, untrack } from "@stoa/view";
import { type WorkFilePreview, WorkScreen } from "@/agent";
import { createToasts } from "@/agent/shell/toast";
import { Button } from "@/ui/button";
import { isPdfFile } from "../pdf-file";
import { filePreviewFixture, previewPdfBytes } from "../test-support/file-preview-fixture";
import PdfFilePreview from "./pdf-file-preview";

export default function PdfFixture(): Child {
  const { controller } = filePreviewFixture();
  const path = signal("한글 보고서.PDF");
  const broken = signal(false);
  const url = URL.createObjectURL(new Blob([previewPdfBytes()], { type: "application/pdf" }));
  const brokenUrl = URL.createObjectURL(new Blob(["broken PDF"], { type: "application/pdf" }));
  onCleanup(() => {
    controller.dispose();
    URL.revokeObjectURL(url);
    URL.revokeObjectURL(brokenUrl);
  });
  // Choosing the damaged file asks the preview to load again.
  const getUrl = () => {
    const damaged = broken();
    return async () => (damaged ? brokenUrl : url);
  };
  const preview = (file: Accessor<WorkFilePreview>) =>
    isPdfFile(untrack(file)) ? PdfFilePreview({ file, getUrl, fixtureSource: true }) : null;
  const show = (next: string, damaged = false) => {
    path.set(next);
    broken.set(damaged);
  };
  return (
    <main class="flex h-dvh min-w-0 flex-col bg-surface">
      <header class="flex shrink-0 flex-wrap gap-2 border-b border-border p-2">
        <Button variant="outline" onClick={() => show("한글 보고서.PDF")}>
          PDF 열기
        </Button>
        <Button variant="outline" onClick={() => show("한글 보고서.PDF", true)}>
          손상된 PDF
        </Button>
        <Button variant="outline" onClick={() => path.set("archive.zip")}>
          다른 바이너리
        </Button>
        <Button variant="outline" onClick={() => path.set("sample.md")}>
          Markdown
        </Button>
      </header>
      <div class="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkScreen
          controller={controller}
          cwd="/fixture"
          target={() => ({ kind: "file", path: path() })}
          toasts={createToasts()}
          renderUnsupportedFile={preview}
        />
      </div>
    </main>
  );
}
