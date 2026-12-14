import {
  type Accessor,
  batch,
  type Child,
  computed,
  effect,
  type MaybeAccessor,
  onCleanup,
  read,
  render,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import {
  GlobalWorkerOptions,
  getDocument,
  PDFDataRangeTransport,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type RenderTask,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import type { WorkFilePreview } from "@/agent";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import { IconButton } from "@/ui/icon-button";
import {
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  MoveHorizontal,
  ZoomIn,
  ZoomOut,
} from "@/ui/icons";
import { Input } from "@/ui/input";
import { forgetPreview, previewSession, readPreview } from "../e2e/preview";

GlobalWorkerOptions.workerSrc = workerUrl;
const assetBase = import.meta.env.STOA_PDFJS_ASSET_BASE;
type Zoom = "width" | number;

/** The same observed version of the same file: a re-render with equal values does not reopen it. */
const sameVersion = (previous: WorkFilePreview, next: WorkFilePreview) =>
  previous.path === next.path &&
  previous.size === next.size &&
  previous.modifiedAt === next.modifiedAt &&
  previous.revision === next.revision;

export interface LocalPdfPreviewHandle {
  size: number;
  readRange: (begin: number, end: number, signal?: AbortSignal) => Promise<Uint8Array>;
  release(): void;
}

/** A single rendered page keeps long and scanned documents bounded in memory. File versions
 * come from the Host's existing observation; same-machine Desktop reads local ranges over binary
 * IPC while remote clients use Stoa's sealed HTTP range route. */
export default function PdfFilePreview(props: {
  file: MaybeAccessor<WorkFilePreview>;
  /** The function that makes a file's URL, as an accessor: a new one opens the file again. */
  getUrl: Accessor<(path: string) => Promise<string>>;
  /** When present (same-machine Desktop app), reads PDF ranges directly from local disk. */
  openLocalPdf?: () => Promise<LocalPdfPreviewHandle | null>;
  /** The development fixture serves a public sample PDF. */
  fixtureSource?: true;
}): Child {
  const file = computed(() => read(props.file), { equals: sameVersion });
  const getUrl = computed(props.getUrl);
  const pdf = signal<PDFDocumentProxy | null>(null);
  const error = signal<string | null>(null);
  const attempt = signal(0);
  const page = signal(1);
  const pageInput = signal("1");
  const zoom = signal<Zoom>("width");
  const scale = signal(1);

  // A new observed version or an explicit retry reopens the URL even when the path is unchanged.
  effect(() => {
    const { path } = file();
    const urlFor = getUrl();
    attempt();
    let closed = false;
    let loading: PDFDocumentLoadingTask | undefined;
    const abort = new AbortController();
    let previewUrl: string | undefined;
    let localHandle: LocalPdfPreviewHandle | undefined;
    batch(() => {
      pdf.set(null);
      error.set(null);
      page.set(1);
      pageInput.set("1");
    });
    const attachRange = (
      size: number,
      readRange: (begin: number, end: number, signal: AbortSignal) => Promise<Uint8Array>,
    ) => {
      const range = new PDFDataRangeTransport(size, new Uint8Array());
      range.requestDataRange = (begin, end) => {
        void readRange(begin, end, abort.signal)
          .then((bytes) => {
            if (!closed) range.onDataRange(begin, bytes);
          })
          .catch((reason: unknown) => {
            if (!closed) {
              abort.abort();
              error.set(pdfError(reason));
              void loading?.destroy().catch(() => {});
            }
          });
      };
      range.abort = () => abort.abort();
      return range;
    };
    void (async () => {
      let range: PDFDataRangeTransport | undefined;
      let url: string | undefined;
      if (props.openLocalPdf) {
        const local = await props.openLocalPdf();
        if (closed) {
          local?.release();
          return;
        }
        if (local) {
          localHandle = local;
          range = attachRange(local.size, (begin, end, signal) =>
            local.readRange(begin, end, signal),
          );
        }
      }
      if (!range) {
        url = await urlFor(path);
        if (closed) {
          forgetPreview(url);
          return;
        }
        const session = previewSession(url);
        if (!session && !props.fixtureSource) throw new Error(text("previews.pdf.noSession"));
        if (session) {
          previewUrl = url;
          const sealedUrl = url;
          range = attachRange(session.size, (begin, end, signal) =>
            readPreview(sealedUrl, session, begin, end, signal),
          );
        }
      }
      loading = getDocument({
        ...(range ? { range } : { url }),
        withCredentials: true,
        // Fetch only the ranges the reader needs, without eagerly downloading the whole file.
        disableStream: true,
        disableAutoFetch: true,
        rangeChunkSize: 256 * 1024,
        cMapUrl: `${assetBase}cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${assetBase}standard_fonts/`,
        wasmUrl: `${assetBase}wasm/`,
        iccUrl: `${assetBase}iccs/`,
        enableXfa: false,
      });
      const document = await loading.promise;
      if (!closed) pdf.set(document);
    })().catch((reason: unknown) => {
      if (!closed) error.set(pdfError(reason));
    });
    onCleanup(() => {
      closed = true;
      abort.abort();
      localHandle?.release();
      if (previewUrl) forgetPreview(previewUrl);
      // Also stops outstanding range requests and releases the worker's document resources.
      void loading?.destroy().catch(() => {});
    });
  });

  const showPage = (value: number) => {
    const current = page.peek();
    const next = Math.max(1, Math.min(pdf.peek()?.numPages ?? 1, Math.trunc(value) || current));
    batch(() => {
      page.set(next);
      pageInput.set(String(next));
    });
  };
  const commitPage = () => showPage(Number(pageInput.peek()));
  const changeZoom = (factor: number) =>
    zoom.update((current) =>
      Math.max(0.25, Math.min(4, (current === "width" ? scale.peek() : current) * factor)),
    );
  const failed = computed(() => Boolean(error()));

  return (
    <section
      aria-label={text("previews.pdf.label")}
      class="flex min-h-0 min-w-0 flex-1 flex-col text-foreground"
    >
      <div
        role="toolbar"
        aria-label={text("previews.pdf.toolbar")}
        class="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border px-2 py-1"
      >
        <div class="flex items-center gap-1">
          <IconButton
            label={text("previews.pdf.previousPage")}
            tooltip
            disabled={() => !pdf() || page() <= 1}
            onClick={() => showPage(page.peek() - 1)}
          >
            <ChevronLeft />
          </IconButton>
          <Input
            aria-label={text("previews.pdf.page")}
            inputMode="numeric"
            class="w-12 px-1 text-center tabular-nums"
            value={pageInput}
            disabled={() => !pdf()}
            onInput={(event) => pageInput.set(event.currentTarget.value)}
            onBlur={commitPage}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitPage();
              }
              if (event.key === "Escape") pageInput.set(String(page.peek()));
            }}
          />
          <span class="text-meta tabular-nums text-muted-foreground">
            / {() => pdf()?.numPages ?? "—"}
          </span>
          <IconButton
            label={text("previews.pdf.nextPage")}
            tooltip
            disabled={() => {
              const document = pdf();
              return !document || page() >= document.numPages;
            }}
            onClick={() => showPage(page.peek() + 1)}
          >
            <ChevronRight />
          </IconButton>
        </div>
        <div class="flex items-center gap-1">
          <IconButton
            label={text("previews.pdf.zoomOut")}
            tooltip
            disabled={() => !pdf() || scale() <= 0.25}
            onClick={() => changeZoom(0.8)}
          >
            <ZoomOut />
          </IconButton>
          <output
            aria-label={text("previews.pdf.zoom")}
            class="w-12 text-center text-meta tabular-nums text-muted-foreground"
          >
            {() => (pdf() ? `${Math.round(scale() * 100)}%` : "—")}
          </output>
          <IconButton
            label={text("previews.pdf.zoomIn")}
            tooltip
            disabled={() => !pdf() || scale() >= 4}
            onClick={() => changeZoom(1.25)}
          >
            <ZoomIn />
          </IconButton>
          <IconButton
            label={text("previews.pdf.fitWidth")}
            tooltip
            disabled={() => !pdf()}
            aria-pressed={() => zoom() === "width"}
            onClick={() => zoom.set("width")}
          >
            <MoveHorizontal />
          </IconButton>
        </div>
      </div>
      {() => {
        if (failed())
          return (
            <div class="m-auto w-full max-w-copy p-4">
              <Alert
                action={
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => attempt.update((value) => value + 1)}
                  >
                    {text("previews.pdf.retry")}
                  </Button>
                }
              >
                {error}
              </Alert>
            </div>
          );
        const document = pdf();
        if (!document) return <PdfLoading />;
        return (
          <PdfPage
            pdf={document}
            pageNumber={page}
            zoom={zoom}
            onScale={(value) => scale.set(value)}
            onError={(value) => error.set(value)}
          />
        );
      }}
    </section>
  );
}

function PdfLoading(): Child {
  return (
    <div role="status" class="m-auto flex items-center gap-2 p-4 text-muted-foreground">
      <LoaderCircle class="size-4 animate-spin motion-reduce:animate-none" />
      {text("previews.pdf.loading")}
    </div>
  );
}

function PdfPage(props: {
  pdf: PDFDocumentProxy;
  pageNumber: Accessor<number>;
  zoom: Accessor<Zoom>;
  onScale(scale: number): void;
  onError(error: string): void;
}): Child {
  const { pdf } = props;
  let viewport!: HTMLElement;
  let canvas!: HTMLCanvasElement;
  let lastPage = untrack(props.pageNumber);
  const width = signal(0);
  const rendering = signal(true);
  const dom = render(
    <section
      ref={(element) => {
        viewport = element;
      }}
      aria-label={text("previews.pdf.document")}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: This scroll region needs keyboard focus for panning a zoomed PDF.
      tabIndex={0}
      class="relative min-h-0 min-w-0 flex-1 overflow-auto bg-surface-muted p-3 focus-visible:outline-none focus-visible:shadow-focus-inset"
      aria-busy={rendering}
    >
      <Show when={rendering}>
        <div class="absolute inset-0 flex">
          <PdfLoading />
        </div>
      </Show>
      <canvas
        ref={(element) => {
          canvas = element;
        }}
        role="img"
        aria-label={() =>
          text("previews.pdf.pageOf", { page: props.pageNumber(), pages: pdf.numPages })
        }
        class={() => `mx-auto block shadow-layer-pane ${rendering() ? "invisible" : ""}`}
      />
    </section>,
  );

  const measure = () => width.set(Math.max(0, viewport.clientWidth - 24));
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(viewport);
  onCleanup(() => observer.disconnect());

  effect(() => {
    const pageNumber = props.pageNumber();
    const zoom = props.zoom();
    const available = width();
    if (available <= 0) return;
    if (lastPage !== pageNumber) {
      viewport.scrollTop = 0;
      viewport.scrollLeft = 0;
      lastPage = pageNumber;
    }
    let closed = false;
    let task: RenderTask | undefined;
    let page: PDFPageProxy | undefined;
    rendering.set(true);
    void (async () => {
      page = await pdf.getPage(pageNumber);
      if (closed) return;
      const scale = zoom === "width" ? available / page.getViewport({ scale: 1 }).width : zoom;
      const size = page.getViewport({ scale });
      // Bound both pixel memory (48 MiB) and dimensions for mobile canvas implementations.
      const output = Math.min(
        window.devicePixelRatio || 1,
        2,
        Math.sqrt(12_000_000 / (size.width * size.height)),
        4096 / size.width,
        4096 / size.height,
      );
      canvas.width = Math.max(1, Math.floor(size.width * output));
      canvas.height = Math.max(1, Math.floor(size.height * output));
      canvas.style.width = `${size.width}px`;
      canvas.style.height = `${size.height}px`;
      props.onScale(scale);
      task = page.render({
        canvas,
        viewport: size,
        transform: output === 1 ? undefined : [output, 0, 0, output, 0, 0],
      });
      await task.promise;
      if (!closed) rendering.set(false);
    })()
      .catch((reason: unknown) => {
        if (!closed) props.onError(pdfError(reason));
      })
      .finally(() => page?.cleanup());
    onCleanup(() => {
      closed = true;
      task?.cancel();
    });
  });
  return dom;
}

function pdfError(reason: unknown) {
  const name = (reason as { name?: string } | null)?.name;
  if (name === "PasswordException") return text("previews.pdf.passwordProtected");
  if (name === "InvalidPDFException") return text("previews.pdf.invalid");
  return text("previews.pdf.openFailed", {
    reason: reason instanceof Error ? reason.message : String(reason),
  });
}
