import type { ContextAttachment } from "@stoa/agent-core/attachments/types";
import {
  draftContextScope,
  resetContextAttachments,
  setContextAttachments,
  workspaceContextScope,
} from "@stoa/agent-core/context-attachments";
import { effect, root } from "@stoa/view";
import { afterEach, expect, test } from "vitest";
import { composerContext } from "./context-attachments";

const workspace = workspaceContextScope({ serverId: "studio", cwd: "/srv/site" });
const draft = draftContextScope("draft_7");
const note = (id: string): ContextAttachment => ({
  kind: "github.pull_request_comment",
  id,
  title: "PR note",
  text: "Look at the header",
});

afterEach(() => resetContextAttachments());

test("a composer's attachments change only when its own scopes' context does", () => {
  let draws = 0;
  let shown: readonly unknown[] = [];
  const dispose = root((dispose) => {
    const context = composerContext({ own: () => [], scopeKeys: () => [draft] });
    effect(() => {
      draws++;
      shown = context.selected();
    });
    return dispose;
  });
  const first = note("first");
  setContextAttachments(draft, [first]);
  expect(shown).toEqual([first]);
  const seen = draws;
  setContextAttachments(workspace, [note("elsewhere")]);
  setContextAttachments(draft, [first]);
  expect(draws).toBe(seen);
  dispose();
});
