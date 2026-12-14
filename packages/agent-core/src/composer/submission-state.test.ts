import {
  hasUnrecordedPrompt,
  promptAccepted,
  promptRefused,
  promptSent,
  promptsRecorded,
  type SentPrompt,
  unrecordedPrompts,
} from "@stoa/agent-core/submission-state";
import { describe, expect, test } from "vitest";

const sending = ["review", "tests"].reduce<SentPrompt[]>(
  (list, clientMessageId) => promptSent(list, { clientMessageId }),
  [],
);
const waiting = (list: readonly SentPrompt[]) =>
  unrecordedPrompts(list).map(({ clientMessageId }) => clientMessageId);

describe("a sent prompt", () => {
  test("waits for the agent's record, not for the Host's reply", () => {
    const accepted = promptAccepted(sending, "review");
    expect(waiting(accepted)).toEqual(["review", "tests"]);
    const recorded = promptsRecorded(sending, ["review"]);
    expect(waiting(recorded)).toEqual(["tests"]);
    expect(hasUnrecordedPrompt(promptsRecorded(recorded, ["tests"]))).toBe(false);
    expect(hasUnrecordedPrompt(undefined)).toBe(false);
  });

  test.each([
    ["the reply comes first", ["accept", "record"]],
    ["the record comes first", ["record", "accept"]],
  ] as const)("leaves the list once both sides have it, when %s", (_, order) => {
    let list: readonly SentPrompt[] = sending;
    for (const step of order)
      list = step === "accept" ? promptAccepted(list, "review") : promptsRecorded(list, ["review"]);
    expect(list).toEqual([{ clientMessageId: "tests", phase: "sending" }]);
  });

  test("leaves a list nothing happened to as the same list", () => {
    expect(promptAccepted(sending, "unknown")).toBe(sending);
    const accepted = promptAccepted(sending, "review");
    expect(promptAccepted(accepted, "review")).toBe(accepted);
    expect(promptsRecorded(sending, [])).toBe(sending);
    expect(promptsRecorded(sending, ["elsewhere"])).toBe(sending);
    expect(unrecordedPrompts([])).toBe(unrecordedPrompts(undefined));
  });

  test("refused by the Host is taken back unless the record already shows it", () => {
    expect(promptRefused(sending, "review")).toEqual({
      submissions: [{ clientMessageId: "tests", phase: "sending" }],
      outcome: "rejected",
    });
    const recorded = promptsRecorded(sending, ["review"]);
    expect(promptRefused(recorded, "review").outcome).toBe("accepted");
    expect(promptRefused(sending, "unknown")).toEqual({
      submissions: sending,
      outcome: "unknown",
    });
  });

  test("cannot be sent again under the same id", () => {
    expect(() => promptSent(sending, { clientMessageId: "tests" })).toThrow("already exists");
  });
});
