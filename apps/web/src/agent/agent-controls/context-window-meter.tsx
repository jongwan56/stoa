/**
 * How full the agent's context window is: a ring in the Composer's toolbar that appears
 * after positive usage is reported, its wedge filling by the share used, and is named by it. Pointing at it or focusing it opens the details above it; on a phone a press
 * opens them in a sheet.
 */
import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { controlFit, type RingSize, TOOLBAR_DISCS } from "@stoa/agent-core/controls-layout";
import { text } from "@stoa/agent-core/i18n/text";
import { contextUsedPercent } from "@stoa/agent-core/token-display";
import { type Accessor, type Child, computed, Show, signal } from "@stoa/view";
import { DiscButton } from "../composer/disc-button";
import { HoverCard } from "../overlays/hover-card";
import { BottomSheet } from "../overlays/sheet";
import { type ContextUse, ContextWindowDetails } from "./context-window-details";

export interface ContextWindowUsage {
  /** The window's size and the tokens in it, when the agent reported them. */
  limit: number | null;
  used: number | null;
  /** The session's cost in dollars so far. */
  cost?: number | null;
  /** The ring's box and stroke in an icon toolbar. */
  ring?: RingSize;
}

/** A cost in dollars to the cent, or to a hundredth of a cent below one cent; nothing for none. */
function dollars(value: number): string | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  return `$${value.toFixed(value < 0.01 ? 4 : 2)}`;
}

/** Muted below 70%, a warning from there, danger past 90%. */
function fillInk(percentage: number): string {
  if (percentage > 90) return "text-destructive";
  return percentage >= 70 ? "text-warning" : "text-muted-foreground";
}

/**
 * The ring: a hairline around a wedge that fills by the share used, so a short fill reads as an
 * amount rather than a busy spinner's arc. The wedge keeps a stroke's width clear of the ring.
 */
function Ring(props: { size: number; stroke: number; filled: Accessor<number | null> }): Child {
  const middle = props.size / 2;
  const hairline = props.stroke / 2;
  const ring = middle - hairline / 2;
  const wedge = ring - hairline / 2 - props.stroke;
  const center = { cx: String(middle), cy: String(middle) };
  return (
    <svg
      width={props.size}
      height={props.size}
      viewBox={`0 0 ${props.size} ${props.size}`}
      aria-hidden="true"
      fill="none"
      class={() => fillInk(Math.max(0, Math.min(100, props.filled() ?? 0)))}
    >
      <circle {...center} r={String(ring)} stroke-width={String(hairline)} stroke="currentColor" />
      {() => {
        const filled = props.filled();
        if (filled === null) return null;
        const share = Math.max(0, Math.min(100, filled));
        // A circle half the wedge's radius, stroked as wide as that radius, paints the wedge.
        return (
          <circle
            {...center}
            r={String(wedge / 2)}
            stroke-width={String(wedge)}
            pathLength="100"
            transform={`rotate(-90 ${middle} ${middle})`}
            stroke-dasharray="100"
            stroke-dashoffset={String(100 - share)}
            stroke="currentColor"
          />
        );
      }}
    </svg>
  );
}

export function ContextWindowMeter(props: { usage: Accessor<ContextWindowUsage> }): Child {
  const percentage = computed(() => contextUsedPercent(props.usage().used, props.usage().limit));
  const use = computed((): ContextUse | null => {
    const { limit, used } = props.usage();
    const share = percentage();
    return share === null || limit === null || used === null
      ? null
      : { percentage: Math.round(share), maxTokens: limit, usedTokens: used };
  });
  const cost = computed(() => {
    const total = props.usage().cost;
    return typeof total === "number" ? dollars(total) : null;
  });
  const name = () => {
    const current = use();
    return current
      ? text("contextWindow.accessibility", { percentage: current.percentage })
      : text("contextWindow.accessibilityNoData");
  };
  const ringSize = computed(() => props.usage().ring?.size ?? 14);
  const ringStroke = computed(() => props.usage().ring?.strokeWidth ?? 2);
  const ring = () => <Ring size={ringSize()} stroke={ringStroke()} filled={percentage} />;
  const compact = computed(() => isNarrowWindow());
  const disc = () => TOOLBAR_DISCS[controlFit(compact())];

  const control = () => {
    if (compact()) {
      const open = signal(false);
      return [
        <DiscButton
          variant="ghost"
          size={disc}
          label={name}
          testID="context-window-meter"
          press={() => () => open.set(true)}
        >
          {ring}
        </DiscButton>,
        <BottomSheet
          open={open}
          onClose={() => open.set(false)}
          title={text("contextWindow.title")}
          bodyClass="gap-4 px-6 pb-6"
        >
          <ContextWindowDetails use={use} cost={cost} titled={false} />
        </BottomSheet>,
      ];
    }
    return (
      <HoverCard
        side="top"
        offset={8}
        role="dialog"
        label={text("contextWindow.title")}
        testID="context-window-details"
        content={
          <div class="px-2 py-1">
            <ContextWindowDetails use={use} cost={cost} titled />
          </div>
        }
      >
        {(trigger) => (
          // biome-ignore lint/a11y/useSemanticElements: the hover card's trigger is a box around the ring that the keyboard can reach, as the Pane's hover card triggers are
          <div
            ref={trigger}
            role="button"
            tabIndex={0}
            aria-label={name}
            class="relative z-0 flex min-h-0 min-w-0 shrink-0 flex-col"
          >
            <div
              role="img"
              aria-label={name}
              data-testid="context-window-meter"
              class="flex items-center justify-center rounded-full"
              style={() => ({ width: `${disc()}px`, height: `${disc()}px` })}
            >
              {ring}
            </div>
          </div>
        )}
      </HoverCard>
    );
  };
  return (
    <Show when={() => (props.usage().used ?? 0) > 0}>
      <div
        class="grid shrink-0 place-items-center"
        style={() => ({ width: `${disc()}px`, height: `${disc()}px` })}
      >
        {control}
      </div>
    </Show>
  );
}
