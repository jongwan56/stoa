import type { Toaster } from "@stoa/agent-core/toast";
import { describe, expect, it, vi } from "vitest";
import { toastProviderNotice } from "./provider-notice-toast";

// Stoa: the runtime's notice in the App's language (patch 0032).
describe("a provider notice, in Korean", () => {
  it("says the runtime's notice in the App's language and the provider's own as sent", () => {
    const toast = { show: vi.fn(), error: vi.fn() } as unknown as Toaster;
    toastProviderNotice(toast, {
      type: "warning",
      message: "Thinking level applies next turn",
      messageText: { kind: "notice.thinkingAppliesNextTurn" },
    });
    toastProviderNotice(toast, { type: "error", message: "Fast mode is not available" });
    expect(toast.show).toHaveBeenCalledWith("사고 수준은 다음 턴부터 적용됩니다", {
      tone: "warning",
      visibleMs: 5000,
    });
    expect(toast.error).toHaveBeenCalledWith("Fast mode is not available");
  });
});
