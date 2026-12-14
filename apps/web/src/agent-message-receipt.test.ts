// @vitest-environment jsdom
import { expect, test, vi } from "vitest";
import {
  AgentChannelLost,
  AgentCommandRejected,
  AgentMessageReceipt,
  AgentOutcomeUnknown,
  receiptText,
} from "./agent-message-receipt";

test("a send recovery refused goes again once recovery ends, and nothing resends on a clock", async () => {
  vi.useFakeTimers();
  const send = vi.fn(() => true);
  const receipt = new AgentMessageReceipt("same-operation", send);
  const settled = vi.fn();
  void receipt.result.then(settled, settled);
  receipt.resume();
  receipt.receive(false, "agent_recovering");
  await vi.advanceTimersByTimeAsync(600_000);
  expect(settled).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
  receipt.recovered();
  expect(send).toHaveBeenCalledTimes(2);
  // A new snapshot resends what is still unanswered; recovery news alone does not.
  receipt.recovered();
  expect(send).toHaveBeenCalledTimes(2);
  receipt.resume();
  expect(send).toHaveBeenCalledTimes(3);
  receipt.receive(true);
  await receipt.result;
  receipt.resume();
  expect(send).toHaveBeenCalledTimes(3);
  vi.useRealTimers();
});

test.each(["operation_outcome_unknown", "operation_receipt_unavailable"])(
  "%s tells the person at once instead of waiting forever",
  async (code) => {
    const receipt = new AgentMessageReceipt("operation", () => true);
    const rejected = receipt.result.catch((error: unknown) => error);
    receipt.resume();
    receipt.receive(false, code);
    expect(await rejected).toBeInstanceOf(AgentCommandRejected);
  },
);

test("a person reads a sentence for each receipt code, and the Host's own sentence as it is", async () => {
  expect(receiptText("agent_recovering")).toBe(
    "에이전트 세션에 다시 연결하는 중입니다. 잠시 후 다시 시도하세요.",
  );
  expect(receiptText("unknown_agent_pane")).not.toContain("unknown_agent_pane");
  expect(receiptText("이 Host는 x 요청을 지원하지 않습니다")).toBe(
    "이 Host는 x 요청을 지원하지 않습니다",
  );
  expect(receiptText(undefined)).toBe("요청이 거절되었습니다.");

  // A rejected message carries the sentence, not the code.
  const receipt = new AgentMessageReceipt("operation", () => true);
  const rejected = receipt.result.catch((error: unknown) => error);
  receipt.resume();
  receipt.receive(false, "agent_history_unavailable");
  const error = await rejected;
  expect(error).toBeInstanceOf(AgentCommandRejected);
  expect((error as Error).message).toBe("이 대화의 기록을 읽지 못해 요청을 처리할 수 없습니다.");
});

test.each(["operation_outcome_unknown", "operation_receipt_unavailable", "cancel"])(
  "an uncertain send keeps its draft claim (%s)",
  async (code) => {
    const receipt = new AgentMessageReceipt("send", () => true);
    receipt.resume();
    if (code === "cancel") receipt.cancel();
    else receipt.receive(false, code);
    await expect(receipt.result).rejects.toBeInstanceOf(
      code === "cancel" ? AgentChannelLost : AgentOutcomeUnknown,
    );
  },
);
