import type { DiagramRequest, DiagramScheme, DiagramSize } from "./diagram-preview";

/**
 * The conversation between a diagram and the sandboxed frame that draws it. The frame says it is
 * ready, then draws one request at a time and answers each with the drawing's size or a failure.
 */

/** What the frame says, checked: anything else it posts is ignored. */
export type FrameReply =
  | { type: "ready" }
  | { type: "failed"; revision: number }
  | ({ type: "drawn" } & DiagramRequest & DiagramSize);

const isScheme = (value: unknown): value is DiagramScheme => value === "light" || value === "dark";
const isSize = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export function readFrameReply(message: unknown): FrameReply | null {
  if (typeof message !== "object" || message === null) return null;
  const reply = message as Record<string, unknown>;
  if (reply.type === "ready") return { type: "ready" };
  const { revision } = reply;
  if (typeof revision !== "number" || !Number.isInteger(revision)) return null;
  if (reply.type === "failed") return { type: "failed", revision };
  const { source, scheme, width, height } = reply;
  if (reply.type !== "drawn" || typeof source !== "string" || !isScheme(scheme)) return null;
  if (!isSize(width) || !isSize(height)) return null;
  return { type: "drawn", revision, source, scheme, width, height };
}

/**
 * Which revision the frame draws next. One is drawn at a time. Before the first drawing, the
 * revisions that end a line are kept in order, so the diagram appears as soon as a line of it
 * can be drawn; once one is drawn, only the newest waiting revision is.
 */
export class DiagramQueue {
  private ready = false;
  private drewOnce = false;
  private drawing: number | null = null;
  private waiting: DiagramRequest[] = [];

  /** A new revision to draw; returns the request to send now, if any. */
  offer(request: DiagramRequest | null): DiagramRequest | null {
    if (!request) return null;
    const { revision } = request;
    if (this.drawing === revision || this.waiting.some((entry) => entry.revision === revision))
      return null;
    if (this.drewOnce) this.waiting = [request];
    else {
      const last = this.waiting.at(-1);
      const endsLine = last?.source.endsWith("\n") && last.source.trim().includes("\n");
      if (last && !endsLine) this.waiting.pop();
      this.waiting.push(request);
    }
    return this.next();
  }

  /** The frame is ready to draw. */
  opened(): DiagramRequest | null {
    this.ready = true;
    return this.next();
  }

  /** The frame answered `revision`; returns the request to send now, if any. */
  answered(revision: number, drew: boolean): DiagramRequest | null {
    if (revision !== this.drawing) return null;
    this.drawing = null;
    if (drew) {
      this.drewOnce = true;
      this.waiting = this.waiting.slice(-1);
    }
    return this.next();
  }

  private next(): DiagramRequest | null {
    if (!this.ready || this.drawing !== null) return null;
    const request = this.waiting.shift() ?? null;
    this.drawing = request?.revision ?? null;
    return request;
  }
}
