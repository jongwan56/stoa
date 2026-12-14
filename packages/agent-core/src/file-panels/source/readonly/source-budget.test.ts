import {
  EDITABLE_SOURCE_BYTES,
  HIGHLIGHTED_SOURCE_BYTES,
  READONLY_SOURCE_BYTES,
  selectFileTextMode,
} from "@stoa/agent-core/source-budget";
import { describe, expect, it } from "vitest";

describe("source view size limits", () => {
  it.each([
    [0, "editable"],
    [EDITABLE_SOURCE_BYTES, "editable"],
    [EDITABLE_SOURCE_BYTES + 1, "highlighted"],
    [HIGHLIGHTED_SOURCE_BYTES, "highlighted"],
    [HIGHLIGHTED_SOURCE_BYTES + 1, "plain"],
    [READONLY_SOURCE_BYTES, "plain"],
    [READONLY_SOURCE_BYTES + 1, "unsupported"],
  ] as const)("chooses the supported view for %d bytes", (length, mode) => {
    expect(selectFileTextMode(length)).toBe(mode);
  });
});
