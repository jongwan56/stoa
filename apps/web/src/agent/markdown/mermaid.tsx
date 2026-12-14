import { DiagramQueue, readFrameReply } from "@stoa/agent-core/diagram-bridge";
import {
  type DiagramInput,
  DiagramPreview,
  type DiagramRequest,
  type MarkdownPhase,
} from "@stoa/agent-core/diagram-preview";
import { text } from "@stoa/agent-core/i18n/text";
import { SPACING } from "@stoa/agent-core/ui-tokens";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  onCleanup,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { Code, Maximize2, Workflow, X } from "@/ui/icons";
import { HighlightedCodeBlock } from "../code/highlighted-code-block";
import { darkTheme } from "../code/palette";
import { ICON_BUTTON_GLYPH_SIZE, IconButton } from "../controls/icon-button";
import { ZoomableViewport } from "../display/zoomable-viewport";
import { ViewerDialog } from "../overlays/viewer-dialog";

/** The box a diagram takes before its first drawing tells its size. */
const UNDRAWN = { width: 240, height: 240 };
/** The diagram in a Markdown answer is as tall as it is drawn, within these bounds. */
const HEIGHT = { min: 56, max: 480 };

/**
 * The page the sandboxed frame draws diagrams in, Mermaid and all (about 3.5 MB). It is fetched
 * when the first diagram needs it.
 */
const framePage = signal<string | undefined>(undefined);
let fetchingPage = false;

function diagramPage(): string | undefined {
  const page = framePage();
  if (page === undefined && !fetchingPage) {
    fetchingPage = true;
    import("./diagram-frame").then(
      ({ diagramDocument }) => framePage.set(diagramDocument(location.href)),
      () => {
        fetchingPage = false;
      },
    );
  }
  return page;
}

/** Custom properties cannot cross the sandbox boundary, so send their resolved values. */
function diagramColors() {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string) => style.getPropertyValue(`--${name}`).trim();
  return {
    surface: token("surface"),
    mutedSurface: token("surface-muted"),
    raisedSurface: token("surface-raised"),
    ink: token("foreground"),
    line: token("muted-foreground"),
    border: token("border-strong"),
  };
}

/**
 * The frame that draws `preview`'s revisions, one at a time, and reports each drawing back.
 * It takes no pointer, focus or place in the accessibility tree: the viewport around it does.
 */
function DiagramFrame(props: { preview: DiagramPreview; onDrawn?(): void }): Child {
  const { preview } = props;
  const queue = new DiagramQueue();
  const palettes = new Map<DiagramInput["scheme"], ReturnType<typeof diagramColors>>();
  let frame: HTMLIFrameElement | undefined;
  const send = (request: DiagramRequest | null) => {
    if (!request) return;
    const colors = palettes.get(request.scheme);
    if (!colors) throw new Error(`Missing diagram palette for ${request.scheme}`);
    frame?.contentWindow?.postMessage({ type: "render", ...request, colors }, "*");
  };
  const hear = (event: MessageEvent) => {
    if (!frame || event.source !== frame.contentWindow) return;
    const reply = readFrameReply(event.data);
    if (reply?.type === "ready") send(queue.opened());
    else if (reply?.type === "failed") {
      preview.failed(reply.revision);
      send(queue.answered(reply.revision, false));
    } else if (reply?.type === "drawn") {
      const { width, height, ...request } = reply;
      preview.drawn(request, { width, height });
      props.onDrawn?.();
      send(queue.answered(reply.revision, true));
    }
  };
  window.addEventListener("message", hear);
  onCleanup(() => window.removeEventListener("message", hear));
  effect(() => {
    const request = preview.request();
    if (request) {
      palettes.set(request.scheme, diagramColors());
      untrack(() => send(queue.offer(request)));
    }
  });
  return () => {
    const page = diagramPage();
    if (page === undefined) return <div class="size-full" />;
    return (
      <iframe
        aria-hidden="true"
        inert
        ref={(element: HTMLIFrameElement) => {
          frame = element;
        }}
        // The frame runs Mermaid and nothing else: no same origin, forms, popups or navigation.
        sandbox={"allow-scripts" as unknown as DOMTokenList}
        srcdoc={page}
        tabIndex={-1}
        title={text("message.diagram.diagram")}
        class="pointer-events-none block size-full border-0 bg-transparent"
      />
    );
  };
}

/** A preview that follows `input` while this scope lives. */
function follow(input: Accessor<DiagramInput>): DiagramPreview {
  const preview = new DiagramPreview(untrack(input));
  effect(() => {
    const next = input();
    untrack(() => preview.follow(next));
  });
  return preview;
}

type Drawn = { source: string };

/** A diagram over the whole screen, which the reader zooms and moves; it closes from its toolbar,
 * by a press beside the diagram, by Escape and by Back. */
function DiagramViewer(props: { drawing: Accessor<Drawn | null>; close(): void }): Child {
  // The drawing is gone for a moment as the viewer closes; it keeps the last one meanwhile.
  let shown = untrack(props.drawing) as Drawn;
  const preview = follow(() => {
    shown = props.drawing() ?? shown;
    return { source: shown.source, scheme: appScheme(), phase: "complete" };
  });
  let surface: HTMLElement | undefined;
  return (
    <ViewerDialog open onClose={props.close} initialFocus={() => surface}>
      <div
        ref={(element: HTMLElement) => {
          surface = element;
        }}
        tabIndex={-1}
        class="relative flex min-h-0 min-w-0 flex-1 flex-col bg-surface outline-none"
      >
        <ZoomableViewport
          accessibilityLabel={text("message.diagram.diagram")}
          actions={[
            {
              icon: X,
              label: text("common.actions.close"),
              onPress: props.close,
              testID: "mermaid-fullscreen-close",
            },
          ]}
          contentSize={() => preview.shown() ?? UNDRAWN}
          fit={{ padding: SPACING[6] }}
          minScale={1}
          onPressOutsideContent={props.close}
          testID="mermaid-fullscreen-viewport"
          wheelActivation="always"
        >
          <DiagramFrame preview={preview} />
        </ZoomableViewport>
      </div>
    </ViewerDialog>
  );
}

const appScheme = () => (darkTheme() ? "dark" : "light");

/**
 * A Mermaid fence in an answer. It shows as code until its first drawing has painted, and again if
 * it cannot be drawn once complete. Drawn, the diagram sits on the code block's fill at its own
 * height (56px to 480px), in a viewport the reader zooms and moves, whose toolbar shows the source
 * in its place or opens the diagram over the whole screen. Shown as source, the code block carries a
 * way back to the diagram beside its copy action. The frame stays in place, unseen, while the code
 * shows, so the diagram is ready the moment it is drawn.
 */
export function MermaidFence(props: { code: Accessor<string>; phase: Accessor<MarkdownPhase> }) {
  const preview = follow(() => ({
    source: props.code(),
    phase: props.phase(),
    scheme: appScheme(),
  }));
  const painted = signal(false);
  const sourceShown = signal(false);
  const viewing = signal(false);
  const drawn = computed(() => painted() && preview.shown() !== null);
  const picture = computed(() => drawn() && !sourceShown());
  const size = () => preview.shown() ?? UNDRAWN;

  return [
    <Show when={() => !picture()}>
      <div class="relative">
        <HighlightedCodeBlock
          code={props.code}
          language={() => "mermaid"}
          streaming={() => props.phase() === "streaming"}
          action={
            <Show when={() => drawn() && sourceShown()}>
              <span class="flex">
                <IconButton
                  keepSizeOnTouch
                  label={text("message.diagram.viewDiagram")}
                  onPress={() => sourceShown.set(false)}
                >
                  <Workflow size={ICON_BUTTON_GLYPH_SIZE} />
                </IconButton>
              </span>
            </Show>
          }
        />
      </div>
    </Show>,
    <div
      inert={() => !picture()}
      class={() =>
        picture()
          ? "shrink-0 rounded-md bg-interactive-selected"
          : "pointer-events-none absolute inset-x-0 top-0 h-[240px] opacity-0"
      }
    >
      <ZoomableViewport
        accessibilityLabel={() => (picture() ? text("message.diagram.diagram") : undefined)}
        actions={[
          {
            icon: Code,
            label: text("message.diagram.viewSource"),
            onPress: () => sourceShown.set(true),
          },
          {
            icon: Maximize2,
            label: text("message.diagram.fullscreen"),
            onPress: () => viewing.set(true),
            testID: "mermaid-fullscreen",
          },
        ]}
        inlineHeight={() => Math.min(HEIGHT.max, Math.max(HEIGHT.min, size().height))}
        contentSize={size}
        testID="mermaid-viewport"
        wheelActivation="modifier"
      >
        <DiagramFrame preview={preview} onDrawn={() => painted.set(true)} />
      </ZoomableViewport>
    </div>,
    <Show when={() => (viewing() ? preview.shown() : null)}>
      {(drawing) => <DiagramViewer drawing={drawing} close={() => viewing.set(false)} />}
    </Show>,
  ];
}
