import { type Accessor, type Child, onCleanup, signal, untrack } from "@stoa/view";
import type { WorkFilePreview } from "@/agent";
import { text } from "@/i18n/text";
import type { LocalPdfPreviewHandle } from "./pdf-file-preview";

type PdfPreview = typeof import("./pdf-file-preview").default;

/**
 * The PDF preview of a file Pane, its code (and PDF.js) loaded the first time a PDF is shown; a
 * line says it is loading meanwhile.
 */
export function PdfPreviewLoader(props: {
  file: Accessor<WorkFilePreview>;
  getUrl: Accessor<(path: string) => Promise<string>>;
  openLocalPdf?: () => Promise<LocalPdfPreviewHandle | null>;
}): Child {
  const loaded = signal<PdfPreview | null>(null);
  let gone = false;
  onCleanup(() => {
    gone = true;
  });
  void import("./pdf-file-preview").then((module) => {
    if (!gone) loaded.set(module.default);
  });
  return () => {
    const Preview = loaded();
    if (!Preview)
      return (
        <div role="status" class="m-auto p-4 text-muted-foreground">
          {text("previews.pdf.loading")}
        </div>
      );
    return untrack(() =>
      Preview({ file: props.file, getUrl: props.getUrl, openLocalPdf: props.openLocalPdf }),
    );
  };
}
