/** The Agent Pane's settings, kept in the browser's local storage. */
import { READING_WIDTH } from "@stoa/agent-core/ui-tokens";
import type { ActiveTurnBehavior } from "@stoa/agent-protocol/pane-wire";
import { computed } from "@stoa/view/reactive";
import { paneResources } from "./pane-resources";
import { type ResourceOptions, resource } from "./resource";

/** Which key sends: Enter, or Cmd/Ctrl+Enter, which leaves Enter to start a new line. */
export type SendKey = "enter" | "mod-enter";
/** What sending does while the agent works: steer its turn, interrupt it, or queue the message. */
export type SendWhileBusy = ActiveTurnBehavior | "queue";
/** How much of the conversation stays open: all of it, tool calls folded, or past turns folded. */
export type ConversationDetail = "full" | "collapseToolCalls" | "collapseTurns";

export interface PaneSettings {
  sendShortcut: SendKey;
  sendBehavior: SendWhileBusy;
  chatDisplay: ConversationDetail;
  /** Whether reasoning opens as it arrives. */
  autoExpandReasoning: boolean;
  vimKeybindings: boolean;
  /** The conversation's column width in px; the reading width when none was chosen. */
  contentMaxWidth: number | null;
  /** Which view opens a file, by its extension. */
  filePanelAssociations: Record<string, string>;
}

/** Where settings are kept: the browser's local storage, or a stand-in that may answer later. */
interface SettingsStore {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): unknown;
}

/** The browser's local storage, looked up only when read or written. */
const browserStore: SettingsStore = {
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
};

type Changes = Partial<PaneSettings> | ((current: PaneSettings) => Partial<PaneSettings>);

export const APP_SETTINGS_KEY = "@stoa:app-settings";

const defaults: PaneSettings = {
  sendShortcut: "enter",
  sendBehavior: "steer",
  chatDisplay: "collapseTurns",
  autoExpandReasoning: false,
  vimKeybindings: false,
  contentMaxWidth: null,
  filePanelAssociations: {},
};

const DETAILS: readonly unknown[] = ["full", "collapseToolCalls", "collapseTurns"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A typed width as whole px from 600 to 4000; none when it is not a number. */
function columnWidth(value: unknown): number | null {
  const given = typeof value === "number" || (typeof value === "string" && value.trim() !== "");
  const width = given ? Math.floor(Number(value)) : Number.NaN;
  return Number.isFinite(width) ? Math.min(4000, Math.max(600, width)) : null;
}

function fileViews(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  return Object.values(value).every((view) => typeof view === "string")
    ? (value as Record<string, string>)
    : {};
}

/** The settings in what was saved, each field its default when missing or not understood. */
function fromSaved(saved: Record<string, unknown> | null): PaneSettings {
  if (!saved) return defaults;
  const { sendShortcut, sendBehavior, chatDisplay } = saved;
  return {
    sendShortcut: sendShortcut === "mod-enter" ? sendShortcut : "enter",
    sendBehavior: sendBehavior === "interrupt" || sendBehavior === "queue" ? sendBehavior : "steer",
    chatDisplay: DETAILS.includes(chatDisplay)
      ? (chatDisplay as ConversationDetail)
      : defaults.chatDisplay,
    autoExpandReasoning: saved.autoExpandReasoning === true,
    vimKeybindings: saved.vimKeybindings === true,
    contentMaxWidth: columnWidth(saved.contentMaxWidth),
    filePanelAssociations: fileViews(saved.filePanelAssociations),
  };
}

async function readObject(store: SettingsStore, key: string) {
  const json = await store.getItem(key);
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Reads the settings. `saved` is the whole stored object, fields this release does not know
 * included, so a save keeps them.
 */
async function load(store: SettingsStore) {
  const saved = await readObject(store, APP_SETTINGS_KEY);
  return { saved, settings: fromSaved(saved) };
}

/** The last read or save of each store; the next waits for it, so saves made together all land. */
const lastTask = new WeakMap<SettingsStore, Promise<unknown>>();

function afterLast<T>(store: SettingsStore, task: () => Promise<T>): Promise<T> {
  const run = (lastTask.get(store) ?? Promise.resolve()).then(task, task);
  lastTask.set(store, run);
  return run;
}

export function readPaneSettings(store: SettingsStore = browserStore): Promise<PaneSettings> {
  return afterLast(store, async () => (await load(store)).settings);
}

export function savePaneSettings(
  changes: Changes,
  store: SettingsStore = browserStore,
): Promise<PaneSettings> {
  return afterLast(store, async () => {
    const { saved, settings } = await load(store);
    const next = fromSaved({
      ...settings,
      ...(typeof changes === "function" ? changes(settings) : changes),
    });
    await store.setItem(APP_SETTINGS_KEY, JSON.stringify({ ...saved, ...next }));
    return next;
  });
}

/** The conversation's column width: the chosen one, else the reading width. */
export function readingWidth(settings: Pick<PaneSettings, "contentMaxWidth">): number {
  return settings.contentMaxWidth ?? READING_WIDTH;
}

// Read once per page load and kept: the only writer is `updateSettings`, which replaces the value.
const settingsEntry: ResourceOptions<PaneSettings> = {
  key: ["app-settings"],
  freshFor: Infinity,
  keepFor: Infinity,
  load: () => readPaneSettings(),
};

async function updateSettings(changes: Changes) {
  paneResources.set(settingsEntry.key, await savePaneSettings(changes));
}

/**
 * The settings (the defaults until they are read), whether they are still being read, and how to
 * change them. Holds the settings while the caller's scope lives.
 */
export function appSettings() {
  const entry = resource(paneResources, () => settingsEntry);
  return {
    settings: () => entry.data() ?? defaults,
    loading: computed(() => entry.status() === "pending"),
    update: updateSettings,
  };
}
