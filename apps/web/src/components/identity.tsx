/**
 * The names the user gives Workspaces, Tabs and Panes, and the titles and descriptions their agents
 * keep: read from the Server, shown in labels, and changed in the rename dialog that a double
 * click, a context menu or a touch row's menu opens.
 */
import {
  type Accessor,
  type Child,
  createContext,
  type MaybeAccessor,
  onCleanup,
  read,
  readContext,
  type Signal,
  signal,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/ui/dialog";
import { Hint } from "@/ui/hint";
import { Input } from "@/ui/input";
import { api, type IdentityView } from "../api";
import { shownTitle } from "../identity-title";
import { SequentialReader } from "../sequential-reader";
import { unsavedChanges } from "./unsaved-changes";

/** Control connection hints that decide when the identity list is read again. */
export interface IdentitySync {
  /** The control connection is up, so the Server announces title changes. */
  connected: () => void;
  /** The Server announced a changed title or description. */
  changed: () => void;
}

/** The identities this window shows and the rename that edits one. */
export interface IdentityStore {
  /** The hints the control connection gives the store. */
  sync: IdentitySync;
  /** Every identity the Server listed, by id. */
  values: Accessor<Record<string, IdentityView>>;
  /** The title an identity shows, or `fallback`; reactive. */
  titleFor(id: string, fallback: string): string;
  /** Opens the rename dialog for an identity. */
  edit(id: string, fallback: string): void;
  /** The identity being renamed. */
  editing: Accessor<{ id: string; fallback: string; revision: number } | null>;
  refresh(): Promise<IdentityView[]>;
  setEditing(value: { id: string; fallback: string; revision: number } | null): void;
  /** The rename dialog's field, as the last `edit` started it. */
  form: { title: Signal<string>; initialTitle: Signal<string>; error: Signal<string> };
}

function byId(result: IdentityView[]): Record<string, IdentityView> {
  return Object.fromEntries(result.map((item) => [item.id, item]));
}

/**
 * Reads the identities in the current scope when the page shows, when the control connection
 * comes up, and on the Server's announcements; a failed read waits for the next of those.
 */
export function identityStore(): IdentityStore {
  const values = signal<Record<string, IdentityView>>({});
  const editing = signal<{ id: string; fallback: string; revision: number } | null>(null);
  const form = { title: signal(""), initialTitle: signal(""), error: signal("") };
  const poller = new SequentialReader<IdentityView[]>({
    name: "identities",
    load: (abort) => api.identities(abort),
    onValue: (result) => {
      const next = byId(result);
      if (JSON.stringify(values.peek()) !== JSON.stringify(next)) values.set(next);
    },
    enabled: () => document.visibilityState !== "hidden",
  });
  let stopped = false;
  const wake = () => poller.refresh();
  document.addEventListener("visibilitychange", wake);
  poller.refresh();
  onCleanup(() => {
    stopped = true;
    poller.stop();
    document.removeEventListener("visibilitychange", wake);
  });
  const store: IdentityStore = {
    sync: {
      connected: () => {
        if (!stopped) poller.refresh();
      },
      changed: () => {
        if (!stopped) poller.refresh();
      },
    },
    values,
    titleFor: (id, fallback) => shownTitle(values()[id]) || fallback,
    edit: (id, fallback) => {
      const identity = values.peek()[id];
      form.title.set(identity?.manualTitle ?? "");
      form.initialTitle.set(identity?.manualTitle ?? "");
      form.error.set("");
      editing.set({ id, fallback, revision: identity?.revision ?? 0 });
    },
    editing,
    form,
    async refresh() {
      const result = await api.identities();
      values.set(byId(result));
      return result;
    },
    setEditing: (value) => editing.set(value),
  };
  return store;
}

const noIdentities: IdentityStore = {
  sync: { connected: () => {}, changed: () => {} },
  values: () => ({}),
  titleFor: (_id, fallback) => fallback,
  edit: () => {},
  editing: () => null,
  refresh: async () => [],
  setEditing: () => {},
  form: { title: signal(""), initialTitle: signal(""), error: signal("") },
};

const IdentityContext = createContext<IdentityStore>(noIdentities, "identity");

/** The identity store around a view. */
export function identities(): IdentityStore {
  return readContext(IdentityContext);
}

/** `titleFor` of the identity store around a view: an identity's shown title, reactive. */
export function identityTitles(): (id: string, fallback: string) => string {
  const store = identities();
  return (id, fallback) => store.titleFor(id, fallback);
}

/**
 * Gives the views inside the identity store, a new one unless `store` is given, and draws the
 * rename dialog.
 */
export function IdentityProvider(props: { store?: IdentityStore; children: Child }): Child {
  const store = props.store ?? identityStore();
  return (
    <IdentityContext.Provider value={store}>
      {props.children}
      <RenameDialog store={store} />
    </IdentityContext.Provider>
  );
}

function RenameDialog(props: { store: IdentityStore }): Child {
  const { store } = props;
  const { title, initialTitle, error } = store.form;
  const saving = signal(false);
  const leave = unsavedChanges(
    () => title() !== initialTitle(),
    () => saving(),
  );
  const editing = store.editing;
  async function save() {
    const current = untrack(editing);
    if (!current || saving.peek()) return;
    saving.set(true);
    try {
      await api.renameIdentity(current.id, title.peek().trim() || null, current.revision);
      await store.refresh();
      store.setEditing(null);
    } catch (reason) {
      error.set(reason instanceof Error ? reason.message : text("general.error.saveFailed"));
      const result = await store.refresh().catch(() => []);
      const fresh = result.find((item) => item.id === current.id);
      if (fresh) store.setEditing({ ...current, revision: fresh.revision });
    } finally {
      saving.set(false);
    }
  }
  return (
    <>
      <Dialog
        open={() => editing() !== null}
        onOpenChange={(open) => {
          if (!open) leave.requestLeave(() => store.setEditing(null));
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{text("workspaces.identity.title")}</DialogTitle>
            <DialogDescription>{text("workspaces.identity.description")}</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
            class="grid gap-4"
          >
            <Input
              aria-label={text("workspaces.identity.field")}
              value={title}
              maxLength={80}
              placeholder={() => {
                const current = editing();
                if (!current) return "";
                const identity = store.values()[current.id];
                return (
                  shownTitle(identity && { ...identity, manualTitle: null }) ?? current.fallback
                );
              }}
              onInput={(event) => title.set(event.currentTarget.value)}
            />
            {() => (error() ? <Alert>{error()}</Alert> : null)}
            <DialogFooter>
              <DialogClose type="button" variant="outline">
                {text("general.action.cancel")}
              </DialogClose>
              <Button type="submit" disabled={saving}>
                {() => (saving() ? text("general.action.saving") : text("general.action.save"))}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {leave.confirmation}
    </>
  );
}

export function IdentityLabel(props: {
  id: MaybeAccessor<string>;
  fallback: MaybeAccessor<string>;
  description?: boolean;
  /** Formats the label while keeping the full title in its Hint. */
  formatTitle?: (title: string) => string;
  /** Optional extra line appended to the Hint (for example, what opened the Pane). */
  hintSuffix?: MaybeAccessor<string | null | undefined>;
}): Child {
  const store = identities();
  const identity = () => store.values()[read(props.id)];
  const title = () => shownTitle(identity()) || read(props.fallback);
  const description = () => identity()?.description || "";
  const suffix = () => read(props.hintSuffix) || "";
  return (
    <Hint
      text={
        props.formatTitle || props.hintSuffix !== undefined
          ? () => {
              const lines = [props.formatTitle ? title() : "", description(), suffix()].filter(
                Boolean,
              );
              return lines.length > 0 ? (
                <span class="whitespace-pre-line">{lines.join("\n")}</span>
              ) : (
                ""
              );
            }
          : description
      }
    >
      {(trigger) => (
        <span class="grid min-w-0" ref={trigger.ref}>
          <span class="truncate" data-identity-title={() => read(props.id)}>
            {() => props.formatTitle?.(title()) ?? title()}
          </span>
          {props.description
            ? () =>
                description() ? (
                  <span class="line-clamp-2 whitespace-normal text-caption font-normal text-muted-foreground">
                    {description}
                  </span>
                ) : null
            : null}
        </span>
      )}
    </Hint>
  );
}
