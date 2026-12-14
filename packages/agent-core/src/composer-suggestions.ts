/**
 * The Composer's `/` and `@` suggestions, for its view. A `/` token at the cursor lists the agent's
 * commands, filtered and ranked by what follows the slash; at the start of the text the list also
 * holds Stoa's own commands (not for a new agent's draft, which has nothing to archive or
 * replace). Further in, it lists what the agent's CLI suggests there: all of Claude Code's commands
 * and skills, and only the skills of other agents. Codex mentions a skill with `$` anywhere instead,
 * as its CLI does, so a `$` token lists Codex's skills and a `/` further in lists nothing. An `@`
 * token lists
 * the workspace's files and folders matching what follows it, asked of the Host a moment after
 * typing pauses. A chosen row rewrites the token, except Stoa's own commands, which run at once
 * when the Composer may run them.
 */

import {
  applySlashCommandReplacement,
  type CommandSigil,
  filterAndRankCommandAutocompleteEntries,
  filterInlineSkillCommandEntries,
  findActiveCommandToken,
} from "@stoa/agent-core/command-token";
import { findHighlightRanges } from "@stoa/agent-core/components/ui/highlighted-text-segments";
import { applyFileMentionReplacement, findActiveFileMention } from "@stoa/agent-core/file-mention";
import { text } from "@stoa/agent-core/i18n/text";
import { type LocalCommand, localCommandsFor } from "@stoa/agent-core/local-commands";
import {
  type DraftForCommands,
  type NativeCommand,
  readAgentCommands,
} from "@stoa/agent-core/native-command-catalog";
import { readProviderCatalog } from "@stoa/agent-core/provider-catalog";
import { providerDisplayName } from "@stoa/agent-core/provider-presentation";
import { inDrawnOrder, suggestionCursor } from "@stoa/agent-core/suggestion-navigation";
import type { SuggestionOption, SuggestionStatus } from "@stoa/agent-core/suggestion-options";
import { type Accessor, computed, effect, onCleanup, signal, untrack } from "@stoa/view/reactive";
import type { PaneModel } from "./pane-model";
import { paneResources } from "./pane-resources";
import { resource } from "./resource";

/** Where the field stands: its text and selection. */
export interface FieldPosition {
  text: string;
  selection: { start: number; end: number };
}

export interface SuggestionKey {
  key: string;
  preventDefault(): void;
  input: FieldPosition;
}

type Row = SuggestionOption &
  ({ type: "stoa"; command: LocalCommand } | { type: "agent" } | { type: "path"; path: string });

interface Listing {
  rows: Row[];
  status: SuggestionStatus | null;
}

const hidden: Listing = { rows: [], status: null };
/** Typing pauses this long before the Host is asked for paths. */
const PATH_PAUSE_MS = 180;
/** A command list loading for less than this shows nothing rather than a flash of "loading". */
const LOADING_GRACE_MS = 300;

/** Which of the agent's commands a `/` further into the text lists; none at the start. */
type InlineCommands = "all" | "skills" | null;

function commandRows(
  commands: readonly NativeCommand[],
  query: string,
  forDraft: boolean,
  inline: InlineCommands,
  sigil: CommandSigil,
  provider: string | undefined,
): Row[] {
  const agent = commands.map((command) => ({ source: "provider" as const, command }));
  const stoas = localCommandsFor(provider);
  const stoaNames = new Set(stoas.flatMap(({ name, aliases }) => [name, ...aliases]));
  const pool = inline
    ? inline === "all"
      ? agent
      : filterInlineSkillCommandEntries(agent)
    : [
        ...(forDraft ? [] : stoas.map((command) => ({ source: "client" as const, command }))),
        // An agent command named like one of Stoa's is Stoa's: it is listed once, as Stoa's.
        ...agent.filter(({ command }) => !stoaNames.has(command.name)),
      ];
  const ranked = inDrawnOrder(filterAndRankCommandAutocompleteEntries(pool, query));
  return ranked.map(({ source, command }): Row => {
    const shared = {
      id: command.name,
      label: `${sigil}${command.name}`,
      // The label leads with the sigil the query does not hold.
      matched: findHighlightRanges(query, command.name).map((range) => ({
        start: range.start + 1,
        length: range.length,
      })),
      argumentHint: command.argumentHint || undefined,
    };
    if (source === "client")
      return {
        ...shared,
        type: "stoa",
        command,
        icon: command.kind,
        description: text(command.descriptionKey),
        tag: "Stoa",
      };
    const skill = command.kind === "skill";
    return {
      ...shared,
      type: "agent",
      icon: skill ? "skill" : "command",
      description: command.description,
      tag: skill ? text("agentAutocomplete.skillTag") : undefined,
    };
  });
}

function listed(rows: Row[], emptyMessage: string): Listing {
  return { rows, status: rows.length ? null : { kind: "empty", message: emptyMessage } };
}

/** A draft's choices as the Host's command listing takes them, once the draft can list any. */
function draftConfig(target: DraftForCommands | undefined) {
  if (target?.status !== "ready") return undefined;
  const { provider, cwd, modeId, model, thinkingOptionId, providerOptions } = target.config;
  return {
    provider,
    cwd: cwd.trim(),
    modeId: modeId?.trim() || undefined,
    model: model?.trim() || undefined,
    thinkingOptionId: thinkingOptionId?.trim() || undefined,
    providerOptions:
      providerOptions && Object.keys(providerOptions).length ? providerOptions : undefined,
  };
}

/** `value` once it has stood still for `ms`. */
function settled<T>(value: Accessor<T>, ms: number): Accessor<T> {
  const current = signal(untrack(value));
  effect(() => {
    const next = value();
    const timer = setTimeout(() => current.set(next), ms);
    onCleanup(() => clearTimeout(timer));
  });
  return current;
}

/** Whether `on` has held for `ms` without a break. */
function heldFor(on: Accessor<boolean>, ms: number): Accessor<boolean> {
  const held = signal(false);
  effect(() => {
    if (!on()) {
      held.set(false);
      return;
    }
    const timer = setTimeout(() => held.set(true), ms);
    onCleanup(() => clearTimeout(timer));
  });
  return held;
}

export interface ComposerSuggestionsInput {
  model: PaneModel;
  serverId: string;
  agentId: string;
  /** The Composer's saved text and where its cursor rests in it. */
  text: Accessor<string>;
  caret: Accessor<number>;
  /** A new agent's draft and what its commands depend on; undefined for a live agent. */
  draft?: Accessor<DraftForCommands | undefined>;
  /** Whether the Pane is shown, so its lists may load. */
  active: Accessor<boolean>;
  setText(text: string): void;
  /** A row was taken (or a retry asked for): the field takes the cursor back. */
  applied(): void;
  /** Runs one of Stoa's own commands, when the Composer `canRun` it now. */
  run?(command: LocalCommand): void;
  canRun: Accessor<boolean>;
}

export function composerSuggestions(input: ComposerSuggestionsInput) {
  const { model } = input;
  const target = () => input.draft?.();
  const forDraft = input.draft !== undefined;
  const mention = computed(() =>
    findActiveFileMention({ text: input.text(), cursorIndex: input.caret() }),
  );
  const config = computed(() => draftConfig(target()));
  const cwd = computed(() =>
    forDraft ? (config()?.cwd ?? "") : (model.agent(input.agentId)?.cwd?.trim() ?? ""),
  );
  const provider = computed(() => config()?.provider ?? model.agent(input.agentId)?.provider);
  const slash = computed(() => findActiveCommandToken(input.text(), input.caret(), provider()));
  /** The text Escape closed a command list at: the list stays closed until the text changes. */
  const dismissedAt = signal<string | null>(null);

  const commandsOpen = computed(
    () =>
      !mention() &&
      slash() !== null &&
      dismissedAt() !== input.text() &&
      Boolean(input.serverId && (input.agentId || forDraft)),
  );
  const pathsOpen = computed(() => Boolean(mention() && input.serverId && cwd()));
  /** A draft lists commands once it knows its project and model. */
  const canList = computed(() => !forDraft || config() !== undefined);

  const commands = readAgentCommands({
    model,
    serverId: input.serverId,
    agentId: input.agentId,
    draftConfig: config,
    observe: () => commandsOpen() && canList() && input.active(),
  });
  const commandsLoading = () => canList() && !commands.failed() && commands.loading();
  const commandsFailed = () => canList() && commands.failed();
  const loadingShown = heldFor(commandsOpen, LOADING_GRACE_MS);
  const visible = computed(
    () => pathsOpen() || (commandsOpen() && (!commandsLoading() || loadingShown())),
  );
  // The provider's name only matters for saying whose commands are loading or failed.
  const catalog = readProviderCatalog({
    model,
    cwd,
    active: () => input.active() && commandsOpen() && (commandsLoading() || commandsFailed()),
  });
  const providerLabel = () => {
    const name = provider();
    return name ? providerDisplayName(name, catalog.entries()) : null;
  };

  const pathQuery = settled(() => mention()?.query ?? "", PATH_PAUSE_MS);
  const paths = resource(paneResources, () => {
    const directory = cwd();
    const query = pathQuery();
    return {
      key: ["directorySuggestions", input.serverId, directory, query],
      enabled: pathsOpen() && model.client() !== null,
      freshFor: 15_000,
      keepPrevious: true,
      async load() {
        const client = untrack(model.client);
        if (!client) throw new Error(text("common.errors.daemonClientUnavailable"));
        const found = await client.getDirectorySuggestions({
          cwd: directory,
          query,
          limit: 50,
          includeFiles: true,
          includeDirectories: true,
        });
        if (found.error) throw new Error(found.error);
        if (found.entries?.length)
          return found.entries.filter(({ kind }) => kind === "file" || kind === "directory");
        return (found.directories ?? []).map((path) => ({ path, kind: "directory" as const }));
      },
    };
  });

  const retry = () => {
    commands.retry();
    input.applied();
  };

  const listing = computed((): Listing => {
    if (!visible()) return hidden;
    if (pathsOpen()) {
      if (paths.status() === "pending")
        return {
          rows: [],
          status: { kind: "loading", message: text("agentAutocomplete.searchingWorkspace") },
        };
      const failure = paths.error();
      if (failure)
        return {
          rows: [],
          status: {
            kind: "error",
            title: text("agentAutocomplete.filesFailed"),
            reason: failure.message,
          },
        };
      const rows = inDrawnOrder(paths.data() ?? []).map(
        ({ path, kind }): Row => ({
          type: "path",
          id: `${kind}:${path}`,
          label: path,
          icon: kind === "directory" ? "directory" : "file",
          path,
        }),
      );
      return listed(rows, text("agentAutocomplete.noFiles"));
    }
    const label = providerLabel();
    if (commandsLoading())
      return {
        rows: [],
        status: {
          kind: "loading",
          message: label
            ? text("agentAutocomplete.loadingProviderCommands", { provider: label })
            : text("agentAutocomplete.loadingCommands"),
        },
      };
    if (commandsFailed())
      return {
        rows: [],
        status: {
          kind: "error",
          title: label
            ? text("agentAutocomplete.providerCommandsFailed", { provider: label })
            : text("agentAutocomplete.commandsFailed"),
          reason: commands.error()?.message,
          retry,
        },
      };
    const status = target()?.status;
    const empty =
      status === "no-project"
        ? "chooseProjectForCommands"
        : status === "no-provider"
          ? "chooseModelForCommands"
          : "noCommands";
    const token = slash();
    const inline =
      token?.sigil === "$"
        ? "skills"
        : token?.position === "inline"
          ? provider() === "claude"
            ? "all"
            : "skills"
          : null;
    const rows = commandRows(
      commands.commands(),
      token?.query ?? "",
      forDraft,
      inline,
      token?.sigil ?? "/",
      provider(),
    );
    // A `$` that names no skill is likely just a dollar sign.
    if (token?.sigil === "$" && !rows.length) return hidden;
    return listed(rows, text(`agentAutocomplete.${empty}`));
  });
  const options = computed((): readonly SuggestionOption[] => listing().rows);

  /** Takes `option`, rewriting the token at the field's `position` (the saved text if unknown). */
  function choose(option: SuggestionOption, position?: FieldPosition) {
    const row = option as Row;
    const typed = position?.text ?? untrack(input.text);
    const cursorIndex = position?.selection.start ?? untrack(input.caret);
    if (row.type === "path") {
      const token = findActiveFileMention({ text: typed, cursorIndex });
      if (!token) return;
      input.setText(
        applyFileMentionReplacement({ text: typed, mention: token, relativePath: row.path }),
      );
    } else {
      const token = findActiveCommandToken(typed, cursorIndex, untrack(provider));
      if (position && !token) return;
      if (row.type === "stoa" && input.run && untrack(input.canRun)) {
        input.run(row.command);
        return;
      }
      input.setText(
        token
          ? applySlashCommandReplacement({ text: typed, command: token, commandName: row.id })
          : `/${row.id} `,
      );
    }
    input.applied();
  }

  const cursor = suggestionCursor<SuggestionOption, SuggestionKey>({
    visible,
    options,
    query: () => (commandsOpen() ? (slash()?.query ?? "") : (mention()?.query ?? "")),
    choose: (option, key) => choose(option, key.input),
    escape: () =>
      commandsOpen() && slash()?.position === "start"
        ? () => dismissedAt.set(untrack(input.text))
        : undefined,
  });

  return {
    visible,
    options,
    status: () => listing().status,
    selectedIndex: cursor.selectedIndex,
    keyPress: cursor.keyPress,
    choose,
  };
}
