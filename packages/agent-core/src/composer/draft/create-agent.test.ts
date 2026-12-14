import {
  awaitsHandoff,
  createAttempt,
  createAttempts,
  finishHandoff,
  paneAgentCreation,
} from "@stoa/agent-core/create-agent";
import type { AgentReport } from "@stoa/agent-protocol/pane-wire";
import { beforeEach, expect, test, vi } from "vitest";

const agent = { id: "agent" } as AgentReport;
const prompt = { text: "  first prompt  ", attachments: [], cwd: "/project" };

beforeEach(() => createAttempts.set({}));

test("a draft sends its first prompt once, even when its Composer is drawn again meanwhile", async () => {
  let answer!: (report: AgentReport) => void;
  const create = vi.fn(() => new Promise<AgentReport>((resolve) => (answer = resolve)));
  const created = vi.fn();
  const options = { draftId: "draft", serverId: "host", validate: () => null, create, created };

  const first = paneAgentCreation(options);
  const sending = first.submit(prompt);
  expect(first.submitting()).toBe(true);
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({
      text: "first prompt",
      clientMessageId: "draft:initial-message",
      lifecycle: "active",
    }),
    "/project",
  );

  // The Composer drawn again finds the attempt and cannot start another.
  const again = paneAgentCreation(options);
  expect(again.submitting()).toBe(true);
  await expect(again.submit(prompt)).rejects.toThrow();
  answer(agent);
  await sending;
  expect(create).toHaveBeenCalledOnce();
  expect(created).toHaveBeenCalledWith(agent);
  expect(createAttempt("draft")?.lifecycle).toBe("sent");
  expect(awaitsHandoff("host", "agent")).toBe(true);

  // Only the agent's own Host's history ends the stand-in.
  finishHandoff("other-host", "agent");
  expect(createAttempt("draft")?.lifecycle).toBe("sent");
  finishHandoff("host", "agent");
  expect(createAttempt("draft")).toBeUndefined();
  expect(awaitsHandoff("host", "agent")).toBe(false);
});

test("a refusal says why and leaves the draft to try again", async () => {
  const create = vi
    .fn()
    .mockRejectedValueOnce(new Error("provider is unavailable"))
    .mockResolvedValueOnce(agent);
  const created = vi.fn();
  const creation = paneAgentCreation({
    draftId: "draft",
    serverId: "host",
    validate: () => null,
    create,
    created,
  });
  await expect(creation.submit(prompt)).rejects.toThrow("provider is unavailable");
  expect(creation.submitting()).toBe(false);
  expect(creation.failure()).toBe("provider is unavailable");
  await creation.submit(prompt);
  expect(created).toHaveBeenCalledOnce();
});

test("an empty prompt or a failed check does not reach the Host", async () => {
  const create = vi.fn(async () => agent);
  const creation = paneAgentCreation({
    draftId: "draft",
    serverId: "host",
    validate: ({ cwd }) => (cwd ? null : "Choose a project"),
    create,
    created: () => {},
  });
  await expect(creation.submit({ ...prompt, text: "   " })).rejects.toThrow();
  await expect(creation.submit({ ...prompt, cwd: "" })).rejects.toThrow("Choose a project");
  expect(creation.failure()).toBe("Choose a project");
  expect(create).not.toHaveBeenCalled();
});
