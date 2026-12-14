/**
 * The context the Composer shows after the user's own attachments and sends with them: what its
 * scopes hold (a picked browser element, a review, a pull request's part), less what is being sent
 * and what the user took off. Taking off captured context (a picked element, a change request's
 * part) uses it up; other context is only hidden here until the next send ends. Context that left
 * its scope is forgotten, so attaching it again shows it again.
 */
import type {
  ContextAttachment,
  OwnAttachment,
  TrayAttachment,
} from "@stoa/agent-core/attachments/types";
import { isContextAttachment } from "@stoa/agent-core/attachments/workspace-attachment-utils";
import { collectContextAttachments } from "@stoa/agent-core/context-attachments";
import {
  consumeCapturedContext,
  contextAttachmentKey,
  isCapturedContext,
} from "@stoa/agent-core/context-capture";
import { type Accessor, computed, effect, signal, untrack } from "@stoa/view";

type SendResult = "noop" | "queued" | "submitted" | "failed";

const nothingHidden: ReadonlySet<string> = new Set();

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

export function composerContext(input: {
  own: Accessor<OwnAttachment[]>;
  scopeKeys: Accessor<readonly string[]>;
  /** Opens a review attached as context. */
  inspect?(attachment: ContextAttachment): void;
}) {
  const scoped = computed(() => collectContextAttachments(input.scopeKeys()), {
    equals: sameItems,
  });
  const keyed = computed(() =>
    scoped().map((attachment) => ({ key: contextAttachmentKey(attachment), attachment })),
  );
  const hidden = signal(nothingHidden);
  // Keys whose context left its scope are forgotten.
  effect(() => {
    const present = new Set(keyed().map(({ key }) => key));
    const kept = [...untrack(hidden)].filter((key) => present.has(key));
    if (kept.length !== untrack(hidden).size) hidden.set(new Set(kept));
  });
  const shown = computed(
    () => keyed().flatMap(({ key, attachment }) => (hidden().has(key) ? [] : [attachment])),
    { equals: sameItems },
  );

  const withContext = (own: OwnAttachment[]): TrayAttachment[] => {
    const context = untrack(shown);
    return context.length ? [...own, ...context] : own;
  };
  const hide = (items: readonly TrayAttachment[]) => {
    const keys = items.filter(isContextAttachment).map(contextAttachmentKey);
    const current = untrack(hidden);
    if (keys.some((key) => !current.has(key))) hidden.set(new Set([...current, ...keys]));
  };
  const reveal = () => hidden.set(nothingHidden);

  return {
    /** The user's attachments, then the context shown. */
    selected: computed((): readonly TrayAttachment[] => {
      const own = input.own();
      const context = shown();
      return context.length ? [...own, ...context] : own;
    }),
    /** `own` with the context shown now, as a send takes them. */
    withContext,
    /** Context being sent stays out of the tray until the send ends. */
    hide,
    reveal,
    /** Takes `attachment` off if it is context; false for the user's own. */
    remove(attachment: TrayAttachment | undefined): boolean {
      if (!isContextAttachment(attachment)) return false;
      if (isCapturedContext(attachment)) consumeCapturedContext([attachment]);
      else hide([attachment]);
      return true;
    },
    /** Opens `attachment` if it is a review; false for anything else. */
    open(attachment: TrayAttachment): boolean {
      if (attachment.kind !== "review") return false;
      input.inspect?.(attachment);
      return true;
    },
    /** A send ended: what it delivered is used up, and the context shows again. */
    finish(result: SendResult, sent: readonly TrayAttachment[]) {
      if (result === "submitted") consumeCapturedContext(sent);
      if (result !== "noop") reveal();
    },
  };
}

export type ComposerContext = ReturnType<typeof composerContext>;
