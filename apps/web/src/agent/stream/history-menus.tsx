/**
 * The conversation's menus that go back into its history: forking the agent's session from a turn
 * and rewinding it to a sent message. Each is a row action (its mark alone, named by its tooltip)
 * opening a menu below it. The choice runs the agent's own fork or rewind; until it finishes it
 * stays busy in the open menu, the other choices and the action are blocked, and the menu cannot be
 * closed. It closes once the work ends, whether it failed or not: the Pane reports a failure itself.
 */

import type { ForkTarget } from "@stoa/agent-core/fork-boundary";
import { text } from "@stoa/agent-core/i18n/text";
import { offeredRewinds, type RewindMode } from "@stoa/agent-core/rewind";
import type { AgentCapabilityFlags } from "@stoa/agent-protocol/agent-types";
import { type Accessor, type Child, computed, For, signal, untrack } from "@stoa/view";
import { cn } from "@/lib/utils";
import type { Icon } from "@/ui/icon";
import { FileText, FolderPlus, Layers, MessageSquare, Split, SquarePlus, Undo2 } from "@/ui/icons";
import { ICON_BUTTON_GLYPH_SIZE, IconButton } from "../controls/icon-button";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "../overlays/menu";
import { Tooltip } from "../overlays/tooltip";

interface Choice<Key extends string> {
  key: Key;
  label: string;
  mark: Icon;
  testID: string;
}

function HistoryMenu<Key extends string>(props: {
  label: string;
  mark: Icon;
  align: "start" | "end";
  choices: readonly Choice<Key>[];
  /** What the menu says above its choices. */
  preface?: () => Child;
  /** Work the menu's owner is already doing, which blocks it as a choice of its own would. */
  busy?: Accessor<boolean>;
  testID: string;
  run(key: Key): Promise<void> | void;
}): Child {
  const open = signal(false);
  const running = signal<Key | null>(null);
  const locked = () => Boolean(props.busy?.()) || running() !== null;
  const choose = async (key: Key) => {
    if (untrack(locked)) return;
    running.set(key);
    try {
      await props.run(key);
    } catch {
      // The Pane's action has told the reader already.
    } finally {
      running.set(null);
      open.set(false);
    }
  };
  const Mark = props.mark;
  return (
    <Menu
      open={open}
      onOpenChange={(next) => {
        if (next || untrack(running) === null) open.set(next);
      }}
    >
      <MenuTrigger>
        {(trigger) => (
          <Tooltip content={props.label} delay={250} offset={8} disabled={locked}>
            {(tip) => (
              <IconButton
                label={props.label}
                keepSizeOnTouch
                testID={`${props.testID}-trigger`}
                disabled={locked}
                class={() => cn(open() && "text-foreground")}
                aria-expanded={trigger["aria-expanded"]}
                ref={(element) => {
                  trigger.ref(element);
                  tip.ref(element);
                }}
                onPress={(event) => trigger.onClick(event as MouseEvent)}
              >
                <Mark size={ICON_BUTTON_GLYPH_SIZE} />
              </IconButton>
            )}
          </Tooltip>
        )}
      </MenuTrigger>
      <MenuContent
        side="bottom"
        align={props.align}
        minWidth={220}
        testID={`${props.testID}-content`}
      >
        {props.preface?.()}
        <For each={props.choices} keyBy={(choice) => choice.key}>
          {(choice) => {
            const { key, label, mark: Glyph, testID } = untrack(choice);
            return (
              <MenuItem
                testID={testID}
                closeOnSelect={false}
                disabled={() => locked() && running() !== key}
                leading={<Glyph size={16} class="text-foreground" />}
                status={() => (running() === key ? "pending" : undefined)}
                onSelect={() => void choose(key)}
              >
                {label}
              </MenuItem>
            );
          }}
        </For>
      </MenuContent>
    </Menu>
  );
}

/** Forking the agent's own session from this point, into a new Pane or a new workspace. */
export function ForkMenu(props: { onFork(target: ForkTarget): Promise<void> | void }): Child {
  const testID = "assistant-fork-menu";
  const choice = (key: ForkTarget, label: string): Choice<ForkTarget> => ({
    key,
    label: text(label),
    mark: key === "tab" ? SquarePlus : FolderPlus,
    testID: `${testID}-new-${key}`,
  });
  return (
    <HistoryMenu
      testID={testID}
      label={text("message.actions.forkMenu")}
      mark={Split}
      align="start"
      choices={[
        choice("tab", "message.actions.forkInNewPane"),
        choice("workspace", "message.actions.forkInNewWorkspace"),
      ]}
      run={(target) => props.onFork(target)}
    />
  );
}

const REWIND_MARKS: Record<RewindMode, Icon> = {
  conversation: MessageSquare,
  files: FileText,
  both: Layers,
};

/**
 * Rewinding the agent to this message in the ways the agent offers, after a warning that what
 * follows cannot come back. A read-only conversation and an agent that offers no rewind show none.
 */
export function RewindMenu(props: {
  flags: Accessor<Partial<AgentCapabilityFlags> | undefined>;
  readOnly: Accessor<boolean>;
  busy: Accessor<boolean>;
  onRewind(mode: RewindMode): Promise<void> | void;
}): Child {
  const modes = computed(() => (props.readOnly() ? [] : offeredRewinds(props.flags())), {
    equals: (before, after) => before.join() === after.join(),
  });
  return () => {
    const offered = modes();
    if (offered.length === 0) return null;
    return untrack(() => (
      <HistoryMenu
        testID="rewind-menu"
        label={text("rewind.tooltip")}
        mark={Undo2}
        align="end"
        busy={props.busy}
        choices={offered.map((mode) => ({
          key: mode,
          label: text(`rewind.actions.${mode}`),
          mark: REWIND_MARKS[mode],
          testID: `rewind-menu-${mode}`,
        }))}
        preface={() => [
          <p class="px-3 py-2 text-caption text-muted-foreground">{text("rewind.warning")}</p>,
          <MenuSeparator />,
        ]}
        run={(mode) => props.onRewind(mode)}
      />
    ));
  };
}
