/**
 * How the Composer hands a prompt on: to the agent (steering or interrupting a running turn as set),
 * to the Pane's local queue while a turn runs, or to a draft's first send; and Stoa's own `/`
 * commands, which run at once instead. While a send is under way the Composer is busy and takes no
 * other; the field is emptied as the send starts and gets the prompt back if it fails, with why
 * shown above it. Images being converted are waited for first.
 */
import { leaseAttachment } from "@stoa/agent-core/attachment-leases";
import type { OwnAttachment, TrayAttachment } from "@stoa/agent-core/attachments/types";
import { ownAttachments } from "@stoa/agent-core/attachments/workspace-attachment-utils";
import type { StoaDaemonClient } from "@stoa/agent-core/client";
import { consumeCapturedContext } from "@stoa/agent-core/context-capture";
import { text } from "@stoa/agent-core/i18n/text";
import { type LocalCommand, localCommandFor } from "@stoa/agent-core/local-commands";
import { encodeImagesForAgent } from "@stoa/agent-core/pane-attachments";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import {
  type ComposerPrompt,
  type PromptQueue,
  queuePrompt,
  sendPrompt,
  sendQueuedNow,
  takeQueuedForEditing,
} from "@stoa/agent-core/prompt-actions";
import { createPromptDelivery } from "@stoa/agent-core/prompt-delivery";
import { toErrorMessage } from "@stoa/agent-core/request-error";
import { type Accessor, effect, onCleanup, signal, untrack } from "@stoa/view";
import { AgentChannelLost, AgentOutcomeUnknown } from "../../agent-message-receipt";
import { reloadRequired, requireCompatibleServer } from "../../protocol-guard";
import type { ComposerAttachments } from "./attachments";
import { prepareFiles } from "./draft-transfer";
import type { PersonalDraft } from "./personal-draft";

/** A send that found no Host connection; the notice goes once the Host is back. */
class HostLost extends Error {}

/** Outside a Pane nothing is queued. */
const noQueue: PromptQueue = { read: () => [], write: () => {} };

export function composerSend(input: {
  sync?: PersonalDraft;
  currentText(): string;
  model: PaneModel | null;
  agentId: string;
  cwd: Accessor<string>;
  client: Accessor<StoaDaemonClient | null>;
  /** Whether the agent's turn runs. */
  running: Accessor<boolean>;
  /** Whether a send during a turn steers it rather than interrupting it. */
  steers: Accessor<boolean>;
  attachments: ComposerAttachments;
  /** A draft's first send, in place of sending to an agent. */
  submit?(prompt: ComposerPrompt): Promise<void>;
  runCommand?(command: LocalCommand): Promise<void>;
  /** Called as a prompt is about to go out, and once the agent took it. */
  sending?(): void;
  sent?(): void;
  /** Empties the saved draft once a prompt went out. */
  settleDraft(): void;
  setText(text: string): void;
  setAttachments(items: OwnAttachment[]): void;
  /** Lets the cursor go, for a draft whose send replaces the Composer. */
  blur?(): void;
  imagesFailed(): void;
}) {
  const { attachments, model, agentId } = input;
  const context = attachments.context;
  const busy = signal(false);
  const preparing = signal(false);
  const uploadStatus = signal("");
  let upload: AbortController | undefined;
  const error = signal<string | null>(null);
  const deliver = createPromptDelivery();
  const queue = model?.queue ?? noQueue;
  let live = true;
  let runningCommand = false;
  let waitingForImages = false;
  let hostLost = false;
  onCleanup(() => {
    live = false;
    upload?.abort();
  });
  const fail = (cause: unknown) => {
    hostLost = cause instanceof HostLost;
    error.set(toErrorMessage(cause));
  };
  const clearError = () => {
    hostLost = false;
    error.set(null);
  };
  effect(() => {
    if (input.client() && hostLost) clearError();
  });

  const setAttachments = input.setAttachments;
  const emptyEditor = () => {
    input.setText("");
    setAttachments([]);
  };
  const keep = (prompt: string, items: TrayAttachment[]) => {
    if (!queuePrompt({ agentId, text: prompt, attachments: items, queue })) return;
    emptyEditor();
    context.reveal();
    consumeCapturedContext(items);
  };

  /** Runs one of Stoa's own commands; false when it is not one to run now. */
  const runCommand = (command: LocalCommand): boolean => {
    if (!input.runCommand || !live || reloadRequired()) return false;
    if (busy.peek() || runningCommand) return true;
    runningCommand = true;
    input.blur?.();
    input.settleDraft();
    emptyEditor();
    context.reveal();
    clearError();
    busy.set(true);
    input
      .runCommand(command)
      .catch((cause: unknown) => {
        console.error("[Composer] Failed to run client slash command", cause);
        fail(cause);
      })
      .finally(() => {
        runningCommand = false;
        busy.set(false);
      });
    return true;
  };

  const publish = async (prompt: string, items: TrayAttachment[]) => {
    requireCompatibleServer();
    input.sending?.();
    if (input.submit) {
      await input.submit({ text: prompt, attachments: items, cwd: untrack(input.cwd) });
      return;
    }
    const client = untrack(input.client);
    if (!client || !model) throw new HostLost(text("composer.errors.hostDisconnectedOnSend"));
    const steers = untrack(input.steers);
    await sendPrompt({
      client,
      agentId,
      text: prompt,
      attachments: items,
      encodeImages: encodeImagesForAgent,
      submission: model.submissions,
      activeTurnBehavior: steers ? "steer" : "interrupt",
      activeTurnId: steers
        ? (model.conversation(agentId).turn.peek().turnId ?? undefined)
        : undefined,
    });
    input.sent?.();
  };

  const attempt = async (prompt: ComposerPrompt, queueOnly: boolean) => {
    if (!live || busy.peek() || runningCommand || reloadRequired()) return;
    let items = context.withContext(attachments.own());
    const command = localCommandFor({
      text: prompt.text,
      hasAttachments: items.length > 0,
      provider: model?.agent(agentId)?.provider,
    });
    if (command && runCommand(command)) return;
    const original = items;
    const originalText = input.currentText();
    const nextMessage = () => !!input.currentText() || attachments.own().length > 0;
    let uncertain = false;
    let complete: Awaited<ReturnType<PersonalDraft["claim"]>>;
    const firstFile = items.find((item) => item.kind === "local_file");
    if (input.sync?.active() || firstFile) {
      const controller = new AbortController();
      const progress = (name: string, sent: number, total: number) => {
        const percent = total ? Math.floor((100 * sent) / total) : 0;
        uploadStatus.set(text("composer.attachments.uploadProgress", { name, percent }));
      };
      if (firstFile) {
        upload = controller;
        progress(firstFile.metadata.fileName ?? firstFile.metadata.mimeType, 0, 0);
      }
      busy.set(true);
      preparing.set(true);
      try {
        complete = await input.sync?.claim();
        if (firstFile) {
          const client = untrack(input.client);
          if (!client) throw new HostLost(text("composer.errors.hostDisconnectedOnSend"));
          controller.signal.throwIfAborted();
          items = await prepareFiles(client, items, controller.signal, progress);
          controller.signal.throwIfAborted();
        }
        if (
          !live ||
          originalText !== input.currentText() ||
          JSON.stringify(original) !== JSON.stringify(context.withContext(attachments.own()))
        ) {
          await complete?.(false);
          return;
        }
      } catch (cause) {
        await complete?.(false);
        if (!controller.signal.aborted) fail(cause);
        return;
      } finally {
        upload = undefined;
        uploadStatus.set("");
        preparing.set(false);
        busy.set(false);
      }
    }
    input.blur?.();
    // Clearing the field starts the local attachment sweep. A rejected send must
    // still be able to restore the original files after their Host upload.
    const release = original.flatMap((item) =>
      item.kind === "local_file" || item.kind === "image"
        ? [leaseAttachment(item.metadata.id)]
        : [],
    );
    const result = await deliver({
      prompt: { text: prompt.text, attachments: items },
      intent: queueOnly || (untrack(input.running) && !prompt.forceSend) ? "queue" : "send",
      enabled: true,
      enqueue: (queued) => keep(queued.text, queued.attachments),
      publish: (outgoing) => {
        context.hide(outgoing.attachments);
        return publish(outgoing.text, outgoing.attachments);
      },
      clearEditor: emptyEditor,
      restoreEditor: (failed) => {
        if (!live || (nextMessage() && complete)) {
          uncertain = true;
          return;
        }
        input.setText(failed.text);
        setAttachments(ownAttachments(original));
      },
      markBusy: (sending) => {
        if (sending) clearError();
        busy.set(sending);
      },
      reportError: (cause) => {
        if (!live || cause instanceof AgentChannelLost || cause instanceof AgentOutcomeUnknown)
          uncertain = true;
        console.error("[Composer] Failed to send the prompt", cause);
        fail(cause);
      },
      markSent: () => {
        if (!nextMessage()) input.settleDraft();
      },
    }).finally(() => {
      for (const drop of release) drop();
    });
    context.finish(result, items);
    await complete?.(uncertain ? null : result === "submitted" || result === "queued");
  };

  return {
    preparing,
    uploadStatus,
    cancelUpload: () => upload?.abort(),
    busy: busy as Accessor<boolean>,
    error: error as Accessor<string | null>,
    runCommand,
    /** Sends `prompt` once the images it holds can go. */
    submit(prompt: ComposerPrompt) {
      if (busy.peek() || runningCommand || waitingForImages) return;
      const ready = attachments.readyToSend();
      if (!ready) {
        void attempt(prompt, false);
        return;
      }
      waitingForImages = true;
      void ready.then((converted) => {
        waitingForImages = false;
        if (!live) return;
        if (converted) void attempt(prompt, false);
        else input.imagesFailed();
      });
    },
    /** Keeps `prompt` in the local queue. */
    enqueue(prompt: ComposerPrompt) {
      void attempt(prompt, true);
    },
    /** Takes a queued prompt back into the field. */
    editQueued(id: string) {
      const taken = takeQueuedForEditing({ agentId, id, queue });
      if (!taken) return;
      input.setText(taken.text);
      setAttachments(taken.attachments);
    },
    /** Sends a queued prompt now. */
    async sendQueued(id: string) {
      if (reloadRequired()) return;
      const result = await sendQueuedNow({
        agentId,
        id,
        queue,
        send: (prompt) => publish(prompt.text, prompt.attachments),
      });
      if (result.status === "failed") fail(result.cause);
    },
  };
}
