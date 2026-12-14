/**
 * What the Composer's agent controls share: the toolbar's layout (the glyph sizes of the window's
 * control sizing and which labels it has room for) and the trigger every control is drawn with.
 */
import { type StepPresentation, stepPresentation } from "@stoa/agent-core/composer-density";
import {
  type GlyphStyle as Glyph,
  type ToolbarGlyphStyles,
  toolbarGlyphs,
} from "@stoa/agent-core/controls-layout";
import {
  type Accessor,
  type Child,
  createContext,
  type MaybeAccessor,
  read,
  readContext,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import type { Icon } from "@/ui/icon";
import { ChevronDown } from "@/ui/icons";
import { ComboboxTrigger } from "../overlays/combobox";

export interface ToolbarLayout {
  glyphs: ToolbarGlyphStyles;
  presentation: StepPresentation;
}

const roomy: ToolbarLayout = {
  glyphs: toolbarGlyphs("pointer"),
  presentation: stepPresentation("full"),
};

/** The toolbar's current layout, which the controls inside it read. */
export const ToolbarLayoutContext = createContext<Accessor<ToolbarLayout>>(
  () => roomy,
  "composer-toolbar-layout",
);

export function toolbarLayout(): Accessor<ToolbarLayout> {
  return readContext(ToolbarLayoutContext);
}

/** A toolbar glyph's resting ink: the foreground on touch layouts, muted beside a pointer. */
export function glyphInk(glyph: Glyph): string {
  return glyph.tone === "foreground" ? "text-foreground" : "text-muted-foreground";
}

/** A highlighted feature's icon tint, by the palette name its feature takes. */
export const HIGHLIGHT_INK = {
  blue: "text-primary",
  green: "text-success",
  yellow: "text-warning",
} as const;

/**
 * The box a control's glyph sits in, hidden from assistive technology: the control's own name
 * says what it is.
 */
export function ToolbarGlyph(props: {
  class?: MaybeAccessor<string | undefined>;
  children: Child;
}) {
  return (
    <span
      aria-hidden="true"
      class={() =>
        cn("pointer-events-none flex shrink-0 items-center justify-center", read(props.class))
      }
    >
      {props.children}
    </span>
  );
}

export interface AgentControlTriggerProps {
  /** The glyph's icon, read as the control is drawn (an icon is itself a function). */
  icon: Accessor<Icon>;
  /** Replaces the icon's resting ink, such as a highlighted feature's tint. */
  iconClass?: MaybeAccessor<string | undefined>;
  surface: "toolbar" | "sheet";
  /** The control's name, which a sheet row shows before its value. */
  label: MaybeAccessor<string>;
  /** Replaces the resting ink of the name and value. */
  labelClass?: MaybeAccessor<string | undefined>;
  value?: MaybeAccessor<string | undefined>;
  /** Whether the toolbar shows the value beside the glyph; without it the control is an icon. */
  showToolbarLabel?: MaybeAccessor<boolean>;
  showCaret?: MaybeAccessor<boolean>;
  open?: MaybeAccessor<boolean | undefined>;
  pressed?: MaybeAccessor<boolean | undefined>;
  disabled?: MaybeAccessor<boolean>;
  onPress(): void;
  accessibilityLabel: MaybeAccessor<string>;
  testID?: string;
  ref?: (element: HTMLButtonElement) => void;
}

/**
 * A control that opens a list or acts: in the toolbar its glyph and, with room, its value; in the
 * model sheet a filled row with its glyph, its name and its value.
 */
export function AgentControlTrigger(props: AgentControlTriggerProps): Child {
  const layout = toolbarLayout();
  const sheet = props.surface === "sheet";
  const labelled = () => read(props.showToolbarLabel ?? true);
  const glyph = () => layout().glyphs[labelled() ? "label" : "icon"];
  const valueShown = () => sheet || labelled();
  return (
    <ComboboxTrigger
      variant={sheet ? "row" : "toolbar"}
      iconOnly={() => !sheet && !labelled()}
      open={props.open}
      pressed={props.pressed}
      disabled={() => read(props.disabled ?? false)}
      onPress={() => props.onPress()}
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
      ref={props.ref}
      chevron={null}
    >
      <ToolbarGlyph
        class={() => read(props.iconClass) ?? (sheet ? "text-muted-foreground" : glyphInk(glyph()))}
      >
        {() => {
          const Glyph = props.icon();
          return <Glyph size={sheet ? 16 : glyph().size} />;
        }}
      </ToolbarGlyph>
      {sheet ? (
        <span
          class={() =>
            cn("min-w-0 flex-1 truncate text-left", read(props.labelClass) ?? "text-foreground")
          }
        >
          {props.label}
        </span>
      ) : null}
      {() =>
        valueShown() ? (
          <span
            class={() =>
              cn(
                "min-w-0 shrink truncate font-normal",
                read(props.labelClass) ?? "text-muted-foreground",
                sheet && "max-w-[45%]",
              )
            }
          >
            {() => read(props.value) ?? read(props.label)}
          </span>
        ) : null
      }
      {() =>
        read(props.showCaret ?? false) ? <ChevronDown class="text-muted-foreground" /> : null
      }
    </ComboboxTrigger>
  );
}
