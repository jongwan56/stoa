// @vitest-environment jsdom
import type { ContextAttachment } from "@stoa/agent-core/attachments/types";
import {
  contextAttachments,
  draftContextScope,
  resetContextAttachments,
} from "@stoa/agent-core/context-attachments";
import type { ConversationController } from "@stoa/agent-core/controller";
import type { Child } from "@stoa/view";
import { beforeEach, expect, test, vi } from "vitest";
import { createToasts } from "../shell/toast";
import { mountView } from "../test-kit";
import { WorkScreen } from "./work-screen";

const drawn = vi.hoisted(() => ({ conversation: 0 }));
// Only what the screen hands the Composer's attachments as it opens a stored draft is under test.
vi.mock("@/agent/panels/agent-panel", () => ({
  AgentConversationPanel: () => {
    drawn.conversation += 1;
    return null;
  },
}));
vi.mock("@/agent/shell/pane-root", () => ({
  AgentPaneRoot: ({ children }: { children: Child }) => children,
}));

beforeEach(() => {
  resetContextAttachments();
  drawn.conversation = 0;
});

test("a stored draft opens with the attachments this Web knows and leaves the others out", () => {
  const review = {
    kind: "review",
    reviewDraftKey: "review:draft-7",
    commentCount: 2,
    attachment: { type: "review", comments: [] },
  } as unknown as ContextAttachment;
  // Saved by another Web, of a kind this one neither draws nor sends.
  const unknown = { kind: "terminal_selection", id: "selection-1", text: "ls" };
  const controller = { serverId: "stoa:pane", viewId: "pane" } as ConversationController;

  mountView(
    () => (
      <WorkScreen
        controller={controller}
        cwd="/work"
        target={() => ({
          kind: "draft",
          draftId: "draft-7",
          attachments: [unknown, review] as ContextAttachment[],
        })}
        toasts={createToasts()}
      />
    ),
    null,
  );

  expect(drawn.conversation).toBe(1);
  expect(contextAttachments(draftContextScope("draft-7"))).toEqual([review]);
});
