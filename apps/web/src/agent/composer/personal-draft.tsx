import type { PaneDraft } from "@stoa/agent-core/composer-draft";
import { currentDraftOwner } from "@stoa/agent-core/draft-owner";
import { effect, onCleanup, Show, signal, untrack } from "@stoa/view";
import { Button } from "@/ui/button";
import { draftDevice } from "../../api";
import { base64url, utf8 } from "../../e2e/bytes";
import { sha256 } from "../../e2e/crypto";
import { DraftKeyLost, draftKeys, PairRequired, RefreshKeys } from "../../e2e/draft-key";
import { text } from "../../i18n/text";
import { draftTransfer, PendingFiles, type Snapshot, SyncPaused } from "./draft-transfer";
import type { ComposerField } from "./field";

class SendBlocked extends Error {}

const blank: Snapshot = { text: "", attachments: [], context: false };
type Transfer = ReturnType<typeof draftTransfer>;
type Remote = Awaited<ReturnType<Transfer["read"]>>;
type State =
  | "linking"
  | "pair"
  | "orphaned"
  | "confirmReset"
  | "direct"
  | "localFiles"
  | "local"
  | "waiting"
  | "conflict"
  | "claimed"
  | "context"
  | null;
const fingerprint = async (input: Snapshot) => base64url(await sha256(utf8(JSON.stringify(input))));

export function personalDraft(input: {
  serverId: string;
  first: boolean;
  draft: PaneDraft;
  field: ComposerField;
  focused: () => boolean;
  hasContext: () => boolean;
}) {
  const device = draftDevice();
  if (!device || !input.serverId.startsWith("stoa:")) return;
  const pane = input.serverId.slice(5);
  const { draft, field } = input;
  const state = signal<State>(null);
  const other = signal("");
  let transfer: Transfer | undefined;
  let live = true;
  let sending = false;
  let requesting = false;
  let applying = false;
  let revision = 0;
  let saved = "";
  let storage = "";
  let pending: Remote | undefined;
  let timer: number | undefined;
  let since = 0;
  let chain = Promise.resolve();
  let reading = false;
  let staged = false;
  const snapshot = (): Snapshot => ({
    text: field.text(),
    attachments: untrack(draft.attachments),
    context: untrack(input.hasContext),
  });
  const empty = (value: Snapshot) => !value.text && !value.attachments.length;
  const report = (cause: unknown) => {
    if (cause instanceof SendBlocked || cause instanceof SyncPaused) return;
    if (cause instanceof DraftKeyLost) {
      state.set("orphaned");
      return;
    }
    if (cause instanceof PendingFiles) {
      state.set("waiting");
      other.set(cause.preview);
      return;
    }
    if (state.peek() === "context") return;
    if (cause instanceof RefreshKeys) {
      transfer = undefined;
      pending = undefined;
    }
    if (pending) return;
    if (cause instanceof PairRequired) {
      state.set(cause.awaitingSibling ? "linking" : "pair");
      return;
    }
    state.set("local");
  };
  function serial<T>(operation: () => Promise<T>) {
    const result = chain.then(operation);
    chain = result.then(() => {}, report);
    return result;
  }
  async function remember(version: number, value: Snapshot) {
    saved = await fingerprint(value);
    revision = version;
    staged = false;
    localStorage.setItem(storage, JSON.stringify({ revision, saved }));
  }
  async function stage(value: Snapshot) {
    if (!transfer || staged) return;
    const next = await transfer.stage(value, revision);
    if (next !== undefined) {
      revision = next;
      staged = true;
      localStorage.setItem(storage, JSON.stringify({ revision, saved, staged }));
    }
  }
  async function start(reset = false) {
    if (!device || !currentDraftOwner()) return;
    const keys = await draftKeys(device, reset);
    if (!live || !currentDraftOwner()) return;
    transfer = draftTransfer(device, pane, input.first, keys);
    if (state.peek() !== "local") state.set(null);
    // A rotation preserves the revision namespace. A key reset starts a new one.
    const lineage = keys.historical.keys().next().value ?? keys.commitment;
    storage = `stoa.draft.${device}.${base64url(await sha256(utf8(lineage)))}.${pane}.${input.first}`;
    const prior = localStorage.getItem(storage);
    if (prior) {
      ({ revision, saved, staged = false } = JSON.parse(prior));
    } else {
      saved = await fingerprint(blank);
      revision = 0;
      staged = false;
    }
    await sync();
  }
  function show(value: Snapshot) {
    applying = true;
    try {
      field.replaceText(value.text, field.snapshot().selection);
      draft.setAttachments(value.attachments);
      draft.save();
    } finally {
      applying = false;
    }
  }
  async function sync() {
    if (state.peek() === "direct") return;
    if (
      !live ||
      !currentDraftOwner() ||
      sending ||
      !transfer ||
      field.composing() ||
      pending ||
      state.peek() === "context"
    )
      return;
    since = 0;
    const remote = await transfer.read(revision);
    if (!live || field.composing()) return;
    const current = snapshot();
    const dirty = staged || (await fingerprint(current)) !== saved;
    if (remote.claim || remote.revision !== revision) {
      const value = await transfer.open(remote, !!remote.claim).catch((cause: unknown) => {
        if (cause instanceof PendingFiles) pending = remote;
        throw cause;
      });
      if (!live || field.composing()) return;
      if (
        remote.claim ||
        ((dirty || JSON.stringify(snapshot()) !== JSON.stringify(current)) &&
          JSON.stringify(value) !== JSON.stringify(snapshot()))
      ) {
        pending = remote;
        other.set(
          [
            value.text,
            ...value.attachments.map((item) =>
              item.kind === "image" || item.kind === "local_file"
                ? item.metadata.fileName
                : item.kind,
            ),
          ].join("\n"),
        );
        state.set(remote.claim ? "claimed" : "conflict");
        return;
      }
      show(value);
      await remember(remote.revision, { ...value, context: input.hasContext() });
      state.set(value.context ? "context" : null);
    } else if (dirty) {
      await stage(current);
      // The Server stores at most 500 MiB of ciphertext per owner. Keep the
      // pending manifest, without filling the store with an impossible upload.
      const size = current.attachments.reduce(
        (n, item) =>
          n +
          (item.kind === "local_file" || item.kind === "image" ? (item.metadata.byteSize ?? 0) : 0),
        0,
      );
      if (size >= 500 * 1024 * 1024) {
        state.set("localFiles");
        return;
      }
      const result = await transfer.save(current, revision, {
        pause: () => requesting || !live || since > 0,
      });
      await remember(result.revision, current);
      state.set(null);
      if (JSON.stringify(current) !== JSON.stringify(snapshot())) changed();
    } else state.set(null);
  }
  function refresh() {
    if (sending || !live || reading || !currentDraftOwner()) return;
    since = 0;
    if (!transfer) {
      if (state.peek() === "local" || state.peek() === "linking" || state.peek() === "pair") {
        reading = true;
        void serial(() => start())
          .finally(() => {
            reading = false;
            if (since) changed();
          })
          .catch(() => {});
      }
      return;
    }
    reading = true;
    void serial(async () => {
      if (pending) {
        const remote = await transfer?.read(pending.revision);
        if (
          remote?.revision === pending.revision &&
          (remote?.claim ?? null) === (pending.claim ?? null)
        )
          return;
        state.set(null);
        pending = undefined;
      }
      await sync();
    })
      .finally(() => {
        reading = false;
        if (since) changed();
      })
      .catch(() => {});
  }
  function changed() {
    if (!live) return;
    if (applying || !transfer || sending || pending || state.peek() === "context") return;
    if (state.peek() === "waiting") return;
    if (state.peek() !== "local") state.set(null);
    since ||= Date.now();
    clearTimeout(timer);
    timer = window.setTimeout(refresh, Math.max(0, Math.min(500, since + 3000 - Date.now())));
  }
  effect(() => {
    draft.text();
    draft.attachments();
    input.hasContext();
    untrack(changed);
  });
  const poll = window.setInterval(() => {
    if (!document.hidden && input.focused() && !since) refresh();
  }, 3000);
  const visible = () => {
    draft.save();
    refresh();
  };
  document.addEventListener("visibilitychange", visible);
  window.addEventListener("online", refresh);
  onCleanup(() => {
    live = false;
    clearTimeout(timer);
    clearInterval(poll);
    document.removeEventListener("visibilitychange", visible);
    window.removeEventListener("online", refresh);
  });
  void serial(() => start()).catch(() => {});
  async function resolve(useLocal: boolean) {
    const remote = pending;
    if (!remote || !transfer) return;
    const before = JSON.stringify(snapshot());
    const value = useLocal ? snapshot() : await transfer.open(remote, state.peek() === "waiting");
    if (!live || field.composing()) return;
    const result = await transfer.save(value, remote.revision, { claim: remote.claim });
    if (!live) return;
    if (!useLocal && !field.composing() && JSON.stringify(snapshot()) === before) show(value);
    pending = undefined;
    await remember(result.revision, value);
    state.set(value.context && !useLocal ? "context" : null);
  }
  async function claim(expected: string) {
    // A touch send keeps the keyboard focused. Unlike background sync, it
    // submits the visible textarea value, even before compositionend.
    if (!currentDraftOwner() || !live) throw new SendBlocked(text("requests.deviceChanged"));
    if (sending || JSON.stringify(snapshot()) !== expected)
      throw new SendBlocked(text("panes.sync.retry"));
    if (!transfer && state.peek() === "local") throw new Error(text("panes.sync.local"));
    if (!transfer) return;
    if (pending || state.peek() === "waiting" || state.peek() === "context")
      throw new SendBlocked(text("panes.sync.review"));
    const value = snapshot();
    if (empty(value)) return;
    // Reserve the revision even when the encrypted copy is incomplete or out of space.
    const direct =
      state.peek() === "direct" ||
      state.peek() === "localFiles" ||
      value.attachments.some((item) => item.kind === "local_file");
    sending = true;
    try {
      if (!direct) await stage(value);
      const result = direct
        ? await transfer.reserve(value, revision)
        : await transfer.save(value, revision, { sending: true });
      const held = transfer;
      if (!direct) await remember(result.revision, value);
      return async (success: boolean | null) => {
        try {
          if (success === null) {
            state.set(null);
            return;
          }
          if (!success && direct) {
            await held.release(result.revision, result.operation);
            state.set("local");
            return;
          }
          const next = success ? blank : value;
          const done = await held.save(next, result.revision, { claim: result.operation });
          await remember(done.revision, next);
          state.set(null);
        } catch (cause) {
          report(cause);
        } finally {
          sending = false;
          refresh();
        }
      };
    } catch (cause) {
      sending = false;
      refresh();
      throw cause;
    }
  }
  const action = (key: string, run: () => Promise<void>) => (
    <Button variant="ghost" size="xs" onClick={() => void serial(run).catch(() => {})}>
      {text(key)}
    </Button>
  );
  const visibleStatus = () => {
    const status = state();
    if (!status || status === "linking") return false;
    if (status === "local" || status === "pair")
      return !!draft.text() || draft.attachments().length > 0;
    return true;
  };
  return {
    active: () => state.peek() !== "linking" && state.peek() !== "pair",
    claim: () => {
      const expected = JSON.stringify(snapshot());
      requesting = true;
      return serial(() => claim(expected)).finally(() => {
        requesting = false;
      });
    },
    status: () => (
      <Show when={visibleStatus}>
        <div class="flex flex-wrap items-center justify-end gap-1 px-3 text-caption text-muted-foreground">
          <span role="status">{() => text(`panes.sync.${state()}`)}</span>
          <Show when={() => state() === "local" && !!transfer && !pending}>
            {action("panes.sync.useDirect", async () => {
              state.set("direct");
            })}
          </Show>
          <Show when={() => state() === "direct"}>
            {action("panes.sync.resume", async () => {
              state.set(null);
              await sync();
            })}
          </Show>
          <Show when={() => state() === "orphaned"}>
            {action("panes.sync.reset", async () => {
              state.set("confirmReset");
            })}
          </Show>
          <Show when={() => state() === "confirmReset"}>
            {action("panes.sync.erase", () => start(true))}
            {action("panes.sync.cancel", async () => {
              state.set("orphaned");
            })}
          </Show>
          <Show when={() => state() === "context"}>
            {action("panes.sync.continue", async () => {
              state.set(null);
              await sync();
            })}
          </Show>
          <Show when={() => state() === "waiting"}>
            {action("panes.sync.discardPending", () => resolve(false))}
            <div class="max-h-24 w-full overflow-auto whitespace-pre-wrap break-words">{other}</div>
          </Show>
          <Show when={() => state() === "conflict" || state() === "claimed"}>
            <div class="max-h-24 w-full overflow-auto whitespace-pre-wrap break-words">{other}</div>
            {action("panes.sync.mine", () => resolve(true))}
            {action("panes.sync.theirs", () => resolve(false))}
          </Show>
        </div>
      </Show>
    ),
  };
}
export type PersonalDraft = NonNullable<ReturnType<typeof personalDraft>>;
