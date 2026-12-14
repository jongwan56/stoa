import {
  landOnFetchedTranscript,
  readPreviousTranscriptPage,
} from "@stoa/agent-core/conversation-backfill";
import { HISTORY_PAGE_ROWS } from "@stoa/agent-core/native-history-plan";
import { describe, expect, it, vi } from "vitest";

function request() {
  return {
    agentId: "native-agent",
    page: { epoch: "recorded", startSeq: 10 },
    loading: false,
    fetch: vi.fn(async () => undefined),
    track: vi.fn(),
    onFailure: vi.fn(),
  };
}

describe("older native transcript pages", () => {
  it("omits duplicate requests and requests without an archived page or transport", async () => {
    const input = request();
    await expect(readPreviousTranscriptPage({ ...input, loading: true })).resolves.toBe(false);
    await expect(readPreviousTranscriptPage({ ...input, page: null })).resolves.toBe(false);
    await expect(readPreviousTranscriptPage({ ...input, fetch: undefined })).resolves.toBe(false);
    expect(input.fetch).not.toHaveBeenCalled();
    expect(input.track).not.toHaveBeenCalled();
  });

  it("keeps the native epoch and cursor and tracks loading until the page is read", async () => {
    const input = request();
    await expect(readPreviousTranscriptPage(input)).resolves.toBe(true);
    expect(input.fetch).toHaveBeenCalledExactlyOnceWith({
      cursor: { epoch: "recorded", seq: 10 },
      direction: "before",
      wholeTurns: true,
      limit: HISTORY_PAGE_ROWS,
      timeout: 10_000,
    });
    expect(input.track.mock.calls).toEqual([[true], [false]]);
    expect(input.onFailure).not.toHaveBeenCalled();
  });

  it("reports a failed page and releases the loader for a retry", async () => {
    const input = request();
    const cause = new Error("network");
    input.fetch.mockRejectedValueOnce(cause);
    await expect(readPreviousTranscriptPage(input)).resolves.toBe(false);
    expect(input.onFailure).toHaveBeenCalledExactlyOnceWith(cause, "native-agent");
    expect(input.track.mock.calls).toEqual([[true], [false]]);
  });
});

it("keeps the reader's position if loading the native tail fails", async () => {
  const anchor = vi.fn();
  const report = vi.fn();
  const error = new Error("host disconnected");
  await landOnFetchedTranscript(() => Promise.reject(error), anchor, report);
  expect(anchor).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledExactlyOnceWith(error);
});
