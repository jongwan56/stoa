import { createPromptDelivery } from "@stoa/agent-core/prompt-delivery";
import { describe, expect, it, vi } from "vitest";

function setup(publish: (prompt: { text: string; attachments: string[] }) => Promise<void>) {
  const request = {
    prompt: { text: "   keep this prompt  ", attachments: ["image"] },
    intent: "send" as const,
    enabled: true,
    enqueue: vi.fn(),
    publish,
    clearEditor: vi.fn(),
    restoreEditor: vi.fn(),
    markBusy: vi.fn(),
    markSent: vi.fn(),
    reportError: vi.fn(),
  };
  return { run: createPromptDelivery(), request };
}

describe("prompt delivery", () => {
  it("clears the editor before sending and ignores another attempt while the Host answers", async () => {
    let accept!: () => void;
    const pending = new Promise<void>((resolve) => {
      accept = resolve;
    });
    const publish = vi.fn(() => pending);
    const { run, request } = setup(publish);
    const sending = run(request);

    expect(request.clearEditor).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      text: "keep this prompt",
      attachments: ["image"],
    });
    expect(request.markSent).not.toHaveBeenCalled();
    await expect(run(request)).resolves.toBe("noop");

    accept();
    await expect(sending).resolves.toBe("submitted");
    expect(request.markSent).toHaveBeenCalledOnce();
    expect(request.markBusy.mock.calls).toEqual([[true], [false]]);
  });

  it("hands an active-turn queue request to the queue writer without publishing it", async () => {
    const publish = vi.fn(async () => {});
    const { run, request } = setup(publish);

    await expect(run({ ...request, intent: "queue" })).resolves.toBe("queued");
    expect(request.enqueue).toHaveBeenCalledExactlyOnceWith({
      text: "keep this prompt",
      attachments: ["image"],
    });
    expect(publish).not.toHaveBeenCalled();
    expect(request.markBusy).not.toHaveBeenCalled();
  });

  it.each([new Error("connection lost after delivery"), "unknown failure"])(
    "restores text and attachments when publishing fails: %s",
    async (error) => {
      const { run, request } = setup(async () => {
        throw error;
      });

      await expect(run(request)).resolves.toBe("failed");
      expect(request.restoreEditor).toHaveBeenCalledExactlyOnceWith({
        text: "keep this prompt",
        attachments: ["image"],
      });
      expect(request.reportError).toHaveBeenCalledExactlyOnceWith(error);
      expect(request.markSent).not.toHaveBeenCalled();
      expect(request.markBusy.mock.calls).toEqual([[true], [false]]);
    },
  );

  it("ignores disabled and empty prompts", async () => {
    const publish = vi.fn(async () => {});
    const { run, request } = setup(publish);
    await expect(run({ ...request, enabled: false })).resolves.toBe("noop");
    await expect(run({ ...request, prompt: { text: "  ", attachments: [] } })).resolves.toBe(
      "noop",
    );
    expect(publish).not.toHaveBeenCalled();
    expect(request.clearEditor).not.toHaveBeenCalled();
  });
});
