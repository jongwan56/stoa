import { createHistoryPaintQueue } from "@stoa/agent-core/history-paint";
import { expect, test, vi } from "vitest";

test("repeated geometry notifications share the same scheduled history paint", () => {
  const saved: (() => void)[] = [];
  const resolved = vi.fn();
  const read = vi.fn(() => "count" as const);
  const queue = createHistoryPaintQueue({
    request: (paint) => saved.push(paint),
    cancel: vi.fn(),
    read,
    settled: resolved,
  });
  for (let i = 0; i < 3; i++) {
    queue.schedule();
    queue.schedule();
    expect(saved).toHaveLength(i + 1);
    saved[i]?.();
  }
  expect(resolved).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(3);
  expect(saved).toHaveLength(3);
});
