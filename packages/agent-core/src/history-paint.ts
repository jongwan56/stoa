type Paint = "wait" | "count" | "stop";

export function createHistoryPaintQueue({
  request,
  cancel,
  read,
  settled,
  frames = 2,
}: {
  request(callback: () => void): number;
  cancel(frame: number): void;
  read(): Paint;
  settled(): void;
  frames?: number;
}) {
  let scheduled: number | undefined;
  let remaining = frames;

  function paint() {
    const status = read();
    if (status === "stop") {
      scheduled = undefined;
      return;
    }
    if (remaining > 0 || status === "wait") {
      if (status === "count") remaining -= 1;
      scheduled = request(paint);
      return;
    }
    scheduled = undefined;
    settled();
  }

  return {
    schedule() {
      if (scheduled !== undefined) return;
      remaining = frames;
      scheduled = request(paint);
    },
    clear() {
      if (scheduled === undefined) return;
      cancel(scheduled);
      scheduled = undefined;
    },
  };
}
