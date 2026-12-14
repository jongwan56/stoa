/**
 * The folded controls: one toolbar control with the provider's mark, the model and, with room, the
 * effort, opening a sheet of every control. On a wider screen that is a Dialog with the model list
 * (four and a half rows tall) above the other controls' rows. On a phone it is a Drawer of rows
 * whose model row opens the model list in a second Drawer over it; there, choosing a model goes
 * back to the rows.
 */

import { modelTriggerLabels } from "@stoa/agent-core/composer-density";
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { shortModelLabel } from "@stoa/agent-core/control-selection";
import {
  type ControlFit,
  TOOLBAR_DISCS,
  type ToolbarGlyphStyles,
} from "@stoa/agent-core/controls-layout";
import { text } from "@stoa/agent-core/i18n/text";
import { sheetModelsPage } from "@stoa/agent-core/model-route";
import type { ProviderChoice } from "@stoa/agent-core/provider-picker";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  onCleanup,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import type { Icon } from "@/ui/icon";
import { ShieldOff } from "@/ui/icons";
import { pressHandlers } from "../controls/button";
import { ComboboxTrigger, ComboboxTriggerMeasure } from "../overlays/combobox";
import { ModalSheet, type SheetHeader } from "../overlays/sheet";
import type { ModelPicker } from "./combined-model-selector";
import { AgentControlTrigger, glyphInk, ToolbarGlyph } from "./control";
import { dismissKeyboard } from "./dismiss-keyboard";
import { ModelBrowser, type ModelBrowserState, modelBrowser } from "./model-browser";
import { providerIcon } from "./provider-mark";
import { TailEllipsisText } from "./tail-ellipsis-text";

const SHEET = { snapPoints: ["80%", "90%"], scrollable: false, contentClass: "gap-0 px-0 pb-0" };
/** Four and a half 44px rows and the list's top inset. */
const MODEL_ROWS_HEIGHT = 4 + 4.5 * 44;

type Page = "closed" | "settings" | "models";

export function CompactModelSheet(props: {
  picker: ModelPicker;
  /** The chosen effort's words, which the control shows when there is room. */
  effortLabel: Accessor<string | null>;
  glyphs: Accessor<ToolbarGlyphStyles>;
  sizing: Accessor<ControlFit>;
  showLabels: Accessor<boolean>;
  bypassModeLabel: Accessor<string | null>;
  /** A new agent's draft may switch provider; a running agent keeps its own. */
  canSwitchProvider: boolean;
  /** The other controls' rows. */
  children: Child;
}): Child {
  const { picker } = props;
  const compact = computed(() => isNarrowWindow());
  const providers = computed((): readonly ProviderChoice[] => {
    const all = picker.providers();
    if (props.canSwitchProvider) return all;
    const own = all.find(({ id }) => id === picker.provider()) ?? all[0];
    return own ? [own] : [];
  });
  const input = { ...picker, providers };
  // Its own isDefault is left out: the sheet marks a default model itself.
  const rows = modelBrowser({ ...input, isDefault: undefined });
  const models = modelBrowser({ ...input, isDefault: undefined });

  const page = signal<Page>("closed");
  const sheetOpen = computed(() => page() !== "closed");
  const close = () => {
    if (page.peek() === "closed") return;
    page.set("closed");
    rows.reset();
    models.reset();
    picker.closed?.();
  };
  const toggle = () => {
    if (page.peek() !== "closed") return close();
    dismissKeyboard();
    rows.showAll();
    page.set("settings");
    picker.opened?.();
  };
  const browse = () => {
    if (page.peek() !== "settings") return;
    dismissKeyboard();
    const target = sheetModelsPage({
      providers: untrack(providers),
      provider: untrack(picker.provider),
      canSwitchProvider: props.canSwitchProvider,
    });
    if (target.kind === "provider")
      models.open({ id: target.providerId, label: target.providerLabel });
    else models.showAll();
    page.set("models");
  };
  const back = () => {
    if (page.peek() !== "models") return;
    models.reset();
    page.set("settings");
  };
  const choose = (provider: string, id: string) => {
    picker.choose(provider, id);
    if (page.peek() === "models") back();
    else if (!untrack(compact)) close();
    else {
      dismissKeyboard();
      rows.showAll();
    }
  };

  const markShown = () => picker.provider().trim().length > 0;
  const mark = providerIcon(picker.provider, picker.serverId);
  const asDefault = (label: string) =>
    picker.isDefault() ? text("agentControls.defaultValue", { value: label }) : label;
  const shown = () => asDefault(rows.chosenLabel());
  const name = () => text("modelSelector.selectedModel", { model: shown() });
  const header = computed((): SheetHeader => {
    const own = rows.header();
    const search =
      own.search && !props.canSwitchProvider
        ? { ...own.search, placeholder: text("modelSelector.searchPlaceholder") }
        : own.search;
    return { ...own, title: text("modelSelector.selectModel"), search };
  });
  const retry = { onRetry: picker.retry, retrying: picker.retrying };

  const settingsRows = (): Child =>
    untrack(compact) ? (
      <div data-testid="agent-controls-settings-list" class="border-t border-border bg-background">
        <div class="grid gap-1 px-2 py-3">
          <AgentControlTrigger
            surface="sheet"
            icon={() => mark}
            value={shown}
            label={text("modelSelector.model")}
            onPress={browse}
            disabled={picker.disabled}
            accessibilityLabel={name}
            testID="agent-controls-model"
          />
          {props.children}
        </div>
      </div>
    ) : (
      <div
        data-testid="agent-controls-settings-list"
        class="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain px-2 py-3"
      >
        {props.children}
      </div>
    );

  return [
    <ModelButton
      mark={() => (markShown() ? mark : null)}
      label={() => asDefault(shortModelLabel(rows.triggerLabel()))}
      effort={props.effortLabel}
      glyphs={props.glyphs}
      iconOnly={() => markShown() && !props.showLabels()}
      expanded={sheetOpen}
      disabled={picker.disabled}
      onPress={toggle}
      name={name}
    />,
    <Show when={props.bypassModeLabel}>
      {(mode) => (
        <Button
          {...pressHandlers({ onPress: toggle })}
          variant="ghost"
          size="icon-sm"
          style={() => {
            const disc = `${TOOLBAR_DISCS[props.sizing()]}px`;
            return { width: disc, height: disc };
          }}
          aria-label={() => text("agentControls.mode.withoutApprovals", { mode: mode() })}
          aria-expanded={() => String(sheetOpen())}
          disabled={picker.disabled}
        >
          {() => <ShieldOff class="text-warning" size={props.glyphs().icon.size} />}
        </Button>
      )}
    </Show>,
    <ModalSheet
      {...SHEET}
      header={header}
      open={sheetOpen}
      onClose={close}
      testID="agent-controls-model-sheet"
    >
      {() =>
        compact() ? (
          <ModelList testID="agent-controls-model-viewport" fills>
            <ModelBrowser
              {...retry}
              state={rows}
              onSelect={choose}
              searchAllOnFocus
              rootContent={settingsRows()}
            />
          </ModelList>
        ) : (
          [
            <ModelList testID="agent-controls-model-viewport">
              <ModelBrowser {...retry} state={rows} onSelect={choose} />
            </ModelList>,
            <div class="h-px shrink-0 bg-border" />,
            settingsRows(),
          ]
        )
      }
    </ModalSheet>,
    () =>
      compact() ? (
        <ModelsOverSheet
          browser={models}
          open={() => page() === "models"}
          onClose={back}
          onSelect={choose}
          retry={retry}
        />
      ) : null,
  ];
}

function ModelList(props: { testID: string; fills?: boolean; children: Child }): Child {
  return (
    <div
      data-testid={props.testID}
      class={cn("flex flex-col overflow-hidden bg-background", props.fills && "min-h-0 flex-1")}
      style={
        props.fills
          ? undefined
          : { height: `${MODEL_ROWS_HEIGHT}px`, "min-height": `${MODEL_ROWS_HEIGHT}px` }
      }
    >
      {props.children}
    </div>
  );
}

/** The phone's model list, in a Drawer over the rows' Drawer. */
function ModelsOverSheet(props: {
  browser: ModelBrowserState;
  open: Accessor<boolean>;
  onClose(): void;
  onSelect(provider: string, id: string): void;
  retry: { onRetry?(provider: string): void; retrying?: Accessor<boolean> };
}): Child {
  return (
    <ModalSheet
      {...SHEET}
      header={props.browser.header}
      open={props.open}
      onClose={props.onClose}
      testID="agent-controls-model-browser-sheet"
    >
      <div
        data-testid="agent-controls-model-browser-viewport"
        class="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
      >
        <ModelBrowser
          {...props.retry}
          state={props.browser}
          onSelect={props.onSelect}
          searchAllOnFocus
        />
      </div>
    </ModalSheet>
  );
}

interface Measured {
  of: string;
  room: number;
  full: number;
}

/**
 * The folded controls' toolbar button. The effort shows after the model only while both fit
 * whole; the button measures a copy of itself holding both to know.
 */
function ModelButton(props: {
  mark: Accessor<Icon | null>;
  label: Accessor<string>;
  effort: Accessor<string | null>;
  glyphs: Accessor<ToolbarGlyphStyles>;
  iconOnly: Accessor<boolean>;
  expanded: Accessor<boolean>;
  disabled: Accessor<boolean>;
  onPress(): void;
  name: Accessor<string>;
}): Child {
  const glyph = () => props.glyphs()[props.iconOnly() ? "icon" : "label"];
  const withEffort = computed(() => !props.iconOnly() && props.effort() !== null);
  /** What the measurement depends on. */
  const measuredFor = computed(() =>
    JSON.stringify([glyph().size, props.label(), props.effort(), props.mark() !== null]),
  );
  const measured = signal<Measured | undefined>(undefined);
  let outer: HTMLElement | undefined;
  let copy: HTMLElement | undefined;

  const measure = () => {
    if (!untrack(withEffort) || !outer || !copy) return;
    const room = outer.getBoundingClientRect().width;
    const full = copy.getBoundingClientRect().width;
    if (room <= 0 || full <= 0) return;
    const of = untrack(measuredFor);
    const last = measured.peek();
    if (last?.of !== of || last.room !== room || last.full !== full)
      measured.set({ of, room, full });
  };
  const resized = new ResizeObserver(measure);
  onCleanup(() => resized.disconnect());
  // A new label, effort or glyph is measured once drawn, before the frame is painted.
  effect(() => {
    if (!withEffort()) return;
    measuredFor();
    queueMicrotask(measure);
  });
  const labels = computed(() => {
    const current = measured();
    const fresh = current?.of === measuredFor() ? current : undefined;
    return modelTriggerLabels({ hasThinking: withEffort(), room: fresh?.room, full: fresh?.full });
  });

  return (
    <div
      class="relative flex min-w-0 shrink grow items-center"
      ref={(element) => {
        outer = element;
        resized.observe(element);
      }}
    >
      <ComboboxTrigger
        open={props.expanded}
        disabled={props.disabled}
        iconOnly={props.iconOnly}
        onPress={() => props.onPress()}
        accessibilityLabel={props.name}
        testID="combined-model-selector"
        chevron={null}
      >
        {() => {
          const Mark = props.mark();
          return Mark ? (
            <ToolbarGlyph class={() => glyphInk(glyph())}>
              {() => <Mark size={glyph().size} />}
            </ToolbarGlyph>
          ) : null;
        }}
        {() =>
          props.iconOnly() ? null : (
            <span
              class={() =>
                cn(
                  "flex min-w-0 shrink items-center gap-1 font-normal",
                  labels() === "measuring" && "opacity-0",
                )
              }
            >
              <TailEllipsisText
                text={props.label}
                class="text-muted-foreground"
                testID="combined-model-selector-model-label"
              />
              {() => {
                const effort = props.effort();
                return effort && labels() !== "model" ? (
                  <span
                    data-testid="combined-model-selector-thinking-label"
                    class="shrink-0 truncate text-muted-foreground"
                  >
                    {effort}
                  </span>
                ) : null;
              }}
            </span>
          )
        }
      </ComboboxTrigger>
      {() =>
        withEffort() ? (
          <div
            aria-hidden="true"
            class="pointer-events-none invisible absolute top-0 left-0 shrink-0"
            ref={(element) => {
              copy = element;
              resized.observe(element);
              onCleanup(() => {
                resized.unobserve(element);
                if (copy === element) copy = undefined;
              });
            }}
          >
            <ComboboxTriggerMeasure>
              {() =>
                props.mark() ? (
                  <ToolbarGlyph>
                    <span
                      style={() => ({ width: `${glyph().size}px`, height: `${glyph().size}px` })}
                    />
                  </ToolbarGlyph>
                ) : null
              }
              <span class="flex items-center gap-1 font-normal">
                <span class="whitespace-nowrap">{props.label}</span>
                <span class="whitespace-nowrap">{props.effort}</span>
              </span>
            </ComboboxTriggerMeasure>
          </div>
        ) : null
      }
    </div>
  );
}
