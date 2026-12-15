/**
 * What a conversation does beyond drawing: what it reads of its agent in the Pane model, opening
 * the files and folders its rows name, forking at a turn, and going back to its end (reading the
 * newest page first when the Pane shows an older part of the history).
 */

import { landOnFetchedTranscript } from "@stoa/agent-core/conversation-backfill";
import type { AgentScreenAgent } from "@stoa/agent-core/conversation-state";
import { forkAgent } from "@stoa/agent-core/fork-agent";
import type { ForkBoundary, ForkTarget } from "@stoa/agent-core/fork-boundary";
import type { FileLocation } from "@stoa/agent-core/host-file-location";
import { loadPaneHistory } from "@stoa/agent-core/host-runtime";
import { text } from "@stoa/agent-core/i18n/text";
import { newestPage } from "@stoa/agent-core/native-history-plan";
import { openPaneDirectory, openPaneTarget } from "@stoa/agent-core/navigation";
import { inlinePathOpener } from "@stoa/agent-core/open-inline-path";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import type { InlinePathTarget } from "@stoa/agent-core/path-links";
import type { ConversationList } from "@stoa/agent-core/stream-viewport";
import type { Toaster } from "@stoa/agent-core/toast";
import { type Accessor, computed, effect, onCleanup, untrack } from "@stoa/view";
import type { RunningForkHandler, TurnForkHandler } from "../stream/turn-footer";

export function conversationActions(input: {
  model: PaneModel | null;
  serverId: Accessor<string>;
  agentId: Accessor<string>;
  agent: Accessor<AgentScreenAgent>;
  shown: Accessor<boolean>;
  readOnly: Accessor<boolean>;
  /** The toast forks and the return to the end report failures in. */
  toast: Accessor<Toaster | null | undefined>;
  openFile: Accessor<((location: FileLocation) => void) | undefined>;
  viewport(): ConversationList | null;
}) {
  const { model } = input;
  const conversation = computed(() => model?.conversation(input.agentId()));
  const notice = computed(() => model?.agent(input.agentId()));
  const client = computed(() => model?.client() ?? null);
  const behind = computed(() => conversation()?.hasNewer() === true);
  const workspaceRoot = computed(() => input.agent().cwd?.trim() || "");

  const openLocalFile = (location: FileLocation) => {
    const open = untrack(input.openFile);
    if (open) open(location);
    else if (untrack(input.agent).workspaceId)
      openPaneTarget({ serverId: untrack(input.serverId), target: { ...location, kind: "file" } });
  };
  const paths = computed(() =>
    inlinePathOpener({
      workspaceRoot: workspaceRoot(),
      searchNested: true,
      client: client(),
      openFile: openLocalFile,
      openDirectory: (path) => openPaneDirectory(untrack(input.serverId), path),
    }),
  );
  // A hidden conversation, or one whose opener was replaced, drops the link it was resolving.
  effect(() => {
    const opener = paths();
    if (!input.shown()) opener.cancel();
    onCleanup(() => opener.cancel());
  });
  const openPath = (target: InlinePathTarget, exact?: boolean) => {
    if (untrack(input.shown))
      void untrack(paths)
        .open(target, exact)
        .catch((error: unknown) => untrack(input.toast)?.error(error));
  };

  const fork = (target: ForkTarget, boundary?: ForkBoundary) =>
    forkAgent(untrack(input.serverId), target, boundary, untrack(input.toast));
  const forkable = computed(
    () => model?.features()?.nativeSessionFork === true && !input.readOnly(),
  );
  const forkTailOnly = computed(() => model?.features()?.nativeSessionForkTailOnly === true);
  const forkAnswer: TurnForkHandler = ({ target, boundary }) => fork(target, boundary);
  const forkActive: RunningForkHandler = (target) => fork(target);

  // One return to the end at a time for each conversation.
  let returning: string | null = null;
  async function jumpToEnd() {
    const address = JSON.stringify([untrack(input.serverId), untrack(input.agentId)]);
    const land = () => input.viewport()?.scrollToBottom("jump-to-bottom");
    if (!untrack(behind)) {
      land();
      return;
    }
    if (returning === address) return;
    returning = address;
    const stillHere = () =>
      JSON.stringify([untrack(input.serverId), untrack(input.agentId)]) === address;
    try {
      await landOnFetchedTranscript(
        () => loadPaneHistory(untrack(input.serverId), newestPage()),
        () => {
          if (stillHere()) land();
        },
        (error) => {
          console.warn("Failed to return to the live timeline tail", error);
          if (stillHere()) untrack(input.toast)?.error(text("agentStream.historyLoadFailed"));
        },
      );
    } finally {
      if (returning === address) returning = null;
    }
  }

  return {
    client,
    /** The rows still streaming, while shown and there are any. */
    residentHead: computed(() => {
      const head = input.shown() ? conversation()?.head() : undefined;
      return head?.length ? head : undefined;
    }),
    supportsCursor: computed(() => model?.features()?.agentForkContextCursor === true),
    epoch: computed(() => conversation()?.range()?.epoch ?? null),
    /** The Pane shows history older than the conversation's newest rows. */
    behind,
    retry: computed(() => notice()?.turnRetry ?? null),
    wait: computed(() => notice()?.turnStatus ?? null),
    usage: computed(() => notice()?.usageWarning ?? null),
    workspaceRoot,
    openPath,
    openToolPath: (path: string) => openPath({ raw: path, path }),
    jumpToEnd,
    forkAnswer: computed(() => (forkable() && !forkTailOnly() ? forkAnswer : undefined)),
    forkActive: computed(() => (forkable() ? forkActive : undefined)),
    forkTail: computed(() => (forkable() && forkTailOnly() && !behind() ? forkActive : undefined)),
  };
}
