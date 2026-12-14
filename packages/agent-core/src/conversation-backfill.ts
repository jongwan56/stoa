import { text } from "@stoa/agent-core/i18n/text";
import { pageBefore } from "@stoa/agent-core/native-history-plan";
import type { Toaster } from "@stoa/agent-core/toast";
import { untrack } from "@stoa/view/reactive";
import { loadPaneHistory } from "./host-runtime";
import type { PaneModel } from "./pane-model";

type PageKey = { epoch: string; startSeq: number };
type FetchPlan = ReturnType<typeof pageBefore> & { timeout: number };

export async function readPreviousTranscriptPage({
  agentId,
  page,
  fetch,
  loading,
  track,
  onFailure,
}: {
  agentId: string;
  page: PageKey | null;
  fetch?: (plan: FetchPlan) => Promise<unknown>;
  loading: boolean;
  track(loading: boolean): void;
  onFailure(error: unknown, agentId: string): void;
}): Promise<boolean> {
  if (!fetch || !page || loading) return false;
  const plan = pageBefore({ epoch: page.epoch, seq: page.startSeq });
  track(true);
  try {
    await fetch({ ...plan, timeout: 10_000 });
    return true;
  } catch (error) {
    onFailure(error, agentId);
    return false;
  } finally {
    track(false);
  }
}

/**
 * The older pages of agent `agentId`'s conversation in Pane `model`: whether the Host has one, whether
 * one is loading, a key that changes with each page received, and the request for the next one. A
 * page that fails says so in the Pane's toast.
 */
export function conversationPages(
  model: PaneModel | null,
  serverId: string,
  agentId: string,
  toast?: Toaster | null,
) {
  const conversation = model?.conversation(agentId);
  const synced = () => {
    const page = conversation?.timeline();
    return page?.status === "synced" ? page : null;
  };
  return {
    hasOlder: () => synced()?.older === "available",
    isLoadingOlder: () => conversation?.loadingOlder() === true,
    progressKey: () => {
      const range = synced()?.range;
      return range ? `${range.epoch}:${range.startSeq}` : null;
    },
    loadOlder() {
      const status = untrack(() => conversation?.timeline());
      const page =
        status?.status === "synced" && status.older === "available" ? status.range : null;
      return readPreviousTranscriptPage({
        agentId,
        page,
        fetch: model?.client.peek() ? (request) => loadPaneHistory(serverId, request) : undefined,
        loading: conversation?.loadingOlder.peek() === true,
        track: (loading) => conversation?.loadingOlder.set(loading),
        onFailure(cause, id) {
          console.warn("[Timeline] failed to load older agent history", id, cause);
          toast?.show(text("loadOlderHistory.failed"), {
            tone: "error",
            testID: "agent-load-older-history-toast",
          });
        },
      });
    },
  };
}

export async function landOnFetchedTranscript(
  load: () => Promise<unknown>,
  land: () => void,
  failure: (error: unknown) => void,
): Promise<void> {
  try {
    await load();
    land();
  } catch (error) {
    failure(error);
  }
}
