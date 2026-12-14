import { DiagramQueue, readFrameReply } from "@stoa/agent-core/diagram-bridge";
import {
  type DiagramInput,
  DiagramPreview,
  type DiagramRequest,
} from "@stoa/agent-core/diagram-preview";
import { expect, it, test } from "vitest";

let diagrams = 0;
/** A diagram source no other test drew, so remembered drawings stay out of the way. */
const fresh = (body: string) => `%% ${++diagrams}\n${body}`;
const size = { width: 300, height: 120 };

function streaming(source: string, input: Partial<DiagramInput> = {}) {
  return new DiagramPreview({ source, phase: "streaming", scheme: "light", ...input });
}

function draw(preview: DiagramPreview) {
  const request = preview.request();
  if (!request) throw new Error("Nothing to draw");
  preview.drawn(request, size);
  return request;
}

it("keeps the last drawing up while the next revision is drawn", () => {
  const first = fresh("graph TD\nA-->B");
  const preview = streaming(first);
  expect(preview.shown()).toBeNull();
  draw(preview);
  expect(preview.shown()).toEqual({ source: first, scheme: "light", ...size });

  preview.follow({ source: `${first}\nB-->C`, phase: "streaming", scheme: "light" });
  expect(preview.status()).toBe("pending");
  expect(preview.shown()?.source).toBe(first);
  draw(preview);
  expect(preview.shown()?.source).toBe(`${first}\nB-->C`);
});

it("shows a late drawing of an older revision only while it adds to what is shown", () => {
  const first = fresh("graph TD\nA-->B");
  const preview = streaming(first);
  const old = preview.request() as DiagramRequest;
  preview.follow({ source: `${first}\nB-->C`, phase: "streaming", scheme: "light" });
  preview.drawn(old, size);
  expect(preview.shown()?.source).toBe(first);
  expect(preview.status()).toBe("pending");

  const other = streaming(fresh("graph LR\nX-->Y"));
  const stale = other.request() as DiagramRequest;
  other.follow({ source: fresh("graph LR\nZ-->W"), phase: "streaming", scheme: "light" });
  other.drawn(stale, size);
  expect(other.shown()).toBeNull();
});

test.each(["while streaming", "once complete"])(
  "a source that cannot be drawn shows as code once complete (failure %s)",
  (when) => {
    const good = fresh("graph TD\nA-->B");
    const preview = streaming(good);
    draw(preview);
    preview.follow({ source: `${good}\nB--`, phase: "streaming", scheme: "light" });
    if (when === "once complete")
      preview.follow({ source: `${good}\nB--`, phase: "complete", scheme: "light" });
    preview.failed(preview.revision());
    if (when === "while streaming") {
      expect(preview.shown()?.source).toBe(good);
      preview.follow({ source: `${good}\nB--`, phase: "complete", scheme: "light" });
    }
    expect(preview.status()).toBe("failed");
    expect(preview.shown()).toBeNull();
  },
);

test.each(["streaming", "complete"] as const)(
  "never draws a source that could load or embed anything (%s)",
  (phase) => {
    const good = fresh("graph TD\nA-->B");
    const preview = streaming(good);
    draw(preview);
    preview.follow({ source: `${good}\nstyle A fill:url(https://x.test)`, phase, scheme: "light" });
    expect(preview.status()).toBe("rejected");
    expect(preview.request()).toBeNull();
    expect(preview.shown()?.source ?? null).toBe(phase === "streaming" ? good : null);
  },
);

it("draws again for the other theme and shows a remembered drawing at once", () => {
  const source = fresh("graph TD\nA-->B");
  const preview = new DiagramPreview({ source, phase: "complete", scheme: "light" });
  draw(preview);
  preview.follow({ source, phase: "complete", scheme: "dark" });
  expect(preview.request()?.scheme).toBe("dark");
  // A drawing for the theme no longer shown is ignored.
  preview.drawn({ revision: preview.revision(), source, scheme: "light" }, size);
  expect(preview.status()).toBe("pending");

  const again = new DiagramPreview({ source, phase: "complete", scheme: "light" });
  expect(again.shown()).toEqual({ source, scheme: "light", ...size });
});

const request = (revision: number, source: string): DiagramRequest => ({
  revision,
  source,
  scheme: "light",
});

it("sends one revision at a time, once the frame is ready", () => {
  const queue = new DiagramQueue();
  const first = request(1, "graph TD\nA-->B\n");
  expect(queue.offer(first)).toBeNull();
  expect(queue.opened()).toBe(first);
  const second = request(2, "graph TD\nA-->B\nB-->C\n");
  expect(queue.offer(second)).toBeNull();
  expect(queue.offer(second)).toBeNull();
  expect(queue.answered(1, true)).toBe(second);
  expect(queue.answered(1, true)).toBeNull();
});

it("before the first drawing keeps each revision that ends a line, then only the newest", () => {
  const queue = new DiagramQueue();
  const partial = request(1, "gra");
  const line = request(2, "graph TD\nA-->B\n");
  const half = request(3, "graph TD\nA-->B\nB--");
  const more = request(4, "graph TD\nA-->B\nB-->");
  for (const next of [partial, line, half, more]) queue.offer(next);
  expect(queue.opened()).toBe(line);
  expect(queue.answered(2, true)).toBe(more);

  const after = new DiagramQueue();
  after.opened();
  after.offer(request(1, "graph TD\nA-->B\n"));
  after.answered(1, true);
  expect(after.offer(request(2, "graph TD\nA-->B\nB-->C"))?.revision).toBe(2);
  after.offer(request(3, "graph TD\nx"));
  after.offer(request(4, "graph TD\ny"));
  expect(after.answered(2, false)?.revision).toBe(4);
});

test.each([
  [{ type: "ready" }, { type: "ready" }],
  [
    { type: "failed", revision: 3 },
    { type: "failed", revision: 3 },
  ],
  [
    { type: "drawn", revision: 3, source: "s", scheme: "dark", width: 2, height: 4, extra: 1 },
    { type: "drawn", revision: 3, source: "s", scheme: "dark", width: 2, height: 4 },
  ],
  [{ type: "failed", revision: 1.5 }, null],
  [{ type: "drawn", revision: 3, source: "s", scheme: "sepia", width: 2, height: 4 }, null],
  [{ type: "drawn", revision: 3, source: "s", scheme: "dark", width: Number.NaN, height: 4 }, null],
  ["ready", null],
  [null, null],
])("reads the frame's reply %j", (message, reply) => {
  expect(readFrameReply(message)).toEqual(reply);
});
