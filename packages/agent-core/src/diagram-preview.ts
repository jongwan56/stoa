import { containsUnsafeMermaidSource } from "@stoa/agent-core/diagram-input";
import { type Accessor, signal } from "@stoa/view/reactive";

/** Whether the answer a diagram is in still streams. */
export type MarkdownPhase = "streaming" | "complete";

/**
 * What a Mermaid diagram in an answer shows while its source streams in and once it is complete.
 *
 * Each change of the source (or of the theme it is drawn in) is a new revision to draw. While the
 * answer streams, the last drawing stays up until a newer one arrives, and a drawing of an older
 * revision still replaces it when it shows more of the source that is now there. Once complete, a
 * source that cannot be drawn shows no drawing, so the code stands alone. Source that could load or
 * embed anything is never drawn. Drawings are remembered, so a diagram drawn before shows at once.
 */

export type DiagramScheme = "light" | "dark";

export interface DiagramSize {
  width: number;
  height: number;
}

/** A revision of a diagram to draw. */
export interface DiagramRequest {
  revision: number;
  source: string;
  scheme: DiagramScheme;
}

/** A drawing: the source and theme it shows, at its natural size. */
export interface DiagramDrawing extends DiagramSize {
  source: string;
  scheme: DiagramScheme;
}

export type DiagramStatus = "pending" | "rendered" | "failed" | "rejected";

export interface DiagramInput {
  source: string;
  phase: MarkdownPhase;
  scheme: DiagramScheme;
}

interface State extends DiagramInput {
  revision: number;
  status: DiagramStatus;
  shown: DiagramDrawing | null;
}

const REMEMBERED = 50;
const drawings = new Map<string, DiagramDrawing>();
const drawingKey = (source: string, scheme: DiagramScheme) => `${scheme}\n${source}`;

function remember(drawing: DiagramDrawing) {
  const key = drawingKey(drawing.source, drawing.scheme);
  drawings.delete(key);
  drawings.set(key, drawing);
  if (drawings.size > REMEMBERED) {
    const oldest = drawings.keys().next().value;
    if (oldest !== undefined) drawings.delete(oldest);
  }
}

export class DiagramPreview {
  private readonly state: ReturnType<typeof signal<State>>;

  constructor(input: DiagramInput) {
    this.state = signal(this.revise(input, 1, null));
  }

  private revise(input: DiagramInput, revision: number, shown: DiagramDrawing | null): State {
    const refused = containsUnsafeMermaidSource(input.source);
    const known = drawings.get(drawingKey(input.source, input.scheme)) ?? null;
    return {
      ...input,
      revision,
      status: refused ? "rejected" : "pending",
      shown: refused && input.phase === "complete" ? null : (known ?? shown),
    };
  }

  /** The drawing to show, or null to show the code. */
  readonly shown: Accessor<DiagramDrawing | null> = () => this.state().shown;
  readonly status: Accessor<DiagramStatus> = () => this.state().status;
  readonly revision: Accessor<number> = () => this.state().revision;

  /** The revision still to draw, if any. */
  readonly request: Accessor<DiagramRequest | null> = () => {
    const { status, revision, source, scheme } = this.state();
    return status === "pending" ? { revision, source, scheme } : null;
  };

  /** Follows the answer: a new source or theme is a new revision; completing settles a failure. */
  follow(input: DiagramInput) {
    const now = this.state.peek();
    if (input.source !== now.source || input.scheme !== now.scheme) {
      this.state.set(this.revise(input, now.revision + 1, now.shown));
      return;
    }
    if (input.phase === now.phase) return;
    const settledFailure = input.phase === "complete" && now.status === "failed";
    this.state.set({ ...now, phase: input.phase, shown: settledFailure ? null : now.shown });
  }

  /** A revision was drawn. */
  drawn(request: DiagramRequest, size: DiagramSize) {
    const drawing = { source: request.source, scheme: request.scheme, ...size };
    remember(drawing);
    const now = this.state.peek();
    if (request.scheme !== now.scheme) return;
    if (request.revision === now.revision && request.source === now.source) {
      this.state.set({ ...now, status: "rendered", shown: drawing });
      return;
    }
    // An older revision finished after the source grew: show it if it adds to what is shown.
    const addsToShown =
      now.phase === "streaming" &&
      request.revision < now.revision &&
      now.source.startsWith(request.source) &&
      (now.shown === null || request.source.length > now.shown.source.length);
    if (addsToShown) this.state.set({ ...now, shown: drawing });
  }

  /** A revision could not be drawn. */
  failed(revision: number) {
    const now = this.state.peek();
    if (revision !== now.revision) return;
    this.state.set({
      ...now,
      status: "failed",
      shown: now.phase === "complete" ? null : now.shown,
    });
  }
}
