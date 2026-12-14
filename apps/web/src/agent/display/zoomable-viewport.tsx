import { text } from "@stoa/agent-core/i18n/text";
import type { FitBounds, Size } from "@stoa/agent-core/media-transform";
import {
  type Child,
  For,
  type MaybeAccessor,
  onCleanup,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { Hint } from "@/ui/hint";
import type { Icon } from "@/ui/icon";
import { Scan, ZoomIn, ZoomOut } from "@/ui/icons";
import { ICON_BUTTON_GLYPH_SIZE, IconButton } from "../controls/icon-button";
import { naturalImageSize } from "./image-probe";
import { attachMediaGestures, type MediaGestures } from "./media-gestures";

/** A button the caller adds after the zoom buttons, such as closing the viewer. */
export interface ZoomAction {
  icon: Icon;
  label: string;
  onPress(): void;
  disabled?: boolean;
  testID?: string;
}

export const imageToolbarClass =
  "mb-3 flex max-w-full shrink-0 flex-wrap items-center justify-center self-center rounded-2xl bg-surface p-1 text-foreground shadow-layer-popover";

interface Shared {
  actions?: MaybeAccessor<readonly ZoomAction[]>;
  dockToolbar?: boolean;
  /** Names the picture; without a name it is not announced. */
  accessibilityLabel?: MaybeAccessor<string | undefined>;
  fit?: FitBounds;
  maxScale?: number;
  minScale?: number;
  /** A click beside the picture, not ending a drag. */
  onPressOutsideContent?(): void;
  class?: MaybeAccessor<string | undefined>;
  testID?: string;
  /** `always` zooms with the wheel alone; `modifier` only with ⌘ or Ctrl held. */
  wheelActivation?: "always" | "modifier";
}

export type ZoomableViewportProps = Shared & {
  contentSize: MaybeAccessor<Size>;
  /** The canvas height of an inline drawing, with its toolbar in a track above it. */
  inlineHeight?: MaybeAccessor<number>;
  children: Child;
};

/**
 * A picture the reader can zoom and move, fitted in the box at first. The wheel (with ⌘ or Ctrl,
 * unless `always`) and two fingers zoom about the pointer, a drag moves a zoomed picture and a
 * double click fits it again. By default zoom, fit and the caller's actions sit at the top right
 * as Stoa's filled row actions, shown while the box is pointed at or holds focus and for good
 * once it was touched. Inline drawings reserve an inset and one 24px row, with touch targets
 * extending toward the frame's edge. An attachment viewer reserves a bottom row on an opaque surface.
 */
export function ZoomableViewport(props: ZoomableViewportProps): Child {
  const minScale = props.minScale ?? 0.25;
  const maxScale = props.maxScale ?? 8;
  const touched = signal(false);
  const gestures = signal<MediaGestures | null>(null);
  const scale = () => gestures()?.transform().scale ?? 1;
  const zoom = (factor: number) => untrack(gestures)?.zoomBy(factor);
  const shown = () => props.dockToolbar || touched();
  const buttons = (): readonly ZoomAction[] => [
    {
      icon: ZoomIn,
      label: text("message.diagram.zoomIn"),
      onPress: () => zoom(1.25),
      disabled: scale() >= maxScale,
    },
    {
      icon: ZoomOut,
      label: text("message.diagram.zoomOut"),
      onPress: () => zoom(0.8),
      disabled: scale() <= minScale,
    },
    {
      icon: Scan,
      label: text("message.diagram.resetZoom"),
      onPress: () => untrack(gestures)?.refit(),
      disabled: scale() === 1,
    },
    ...read(props.actions ?? []),
  ];
  const label = () => read(props.accessibilityLabel);
  const inlineHeight = props.inlineHeight;
  const inline = inlineHeight !== undefined;
  const dock = props.dockToolbar;
  const toolbar = (
    <div
      data-testid="zoomable-viewport-toolbar"
      data-content-actions={inline ? "" : undefined}
      class={cn(
        "pointer-events-none",
        dock
          ? imageToolbarClass
          : inline
            ? "content-action-toolbar mt-2 w-full px-2"
            : "absolute top-2 right-2 flex gap-1",
      )}
    >
      <For each={buttons} keyBy={(button) => button.label}>
        {(button) => (
          <Hint text={() => button().label}>
            {(trigger) => (
              <span
                {...trigger}
                class={() =>
                  cn(
                    "flex",
                    shown()
                      ? "pointer-events-auto"
                      : "group-hover/media:pointer-events-auto group-focus-within/media:pointer-events-auto",
                    !shown() &&
                      (inline || !button().disabled) &&
                      "opacity-0 group-hover/media:opacity-100 group-focus-within/media:opacity-100",
                  )
                }
              >
                <IconButton
                  keepSizeOnTouch={inline}
                  variant={dock ? "ghost" : "secondary"}
                  class={
                    dock
                      ? "size-10 max-[360px]:size-9 rounded-full text-foreground hover:bg-interactive-selected hover:text-foreground"
                      : undefined
                  }
                  label={() => button().label}
                  onPress={() => untrack(button).onPress()}
                  disabled={() => Boolean(button().disabled)}
                  testID={untrack(button).testID}
                >
                  {() => {
                    const Glyph = button().icon;
                    return (
                      <Glyph
                        class={dock ? "size-[18px]" : undefined}
                        size={dock ? 18 : ICON_BUTTON_GLYPH_SIZE}
                      />
                    );
                  }}
                </IconButton>
              </span>
            )}
          </Hint>
        )}
      </For>
    </div>
  );
  return (
    <div
      class={() =>
        cn(
          "group/media relative min-h-0 flex-1",
          inline ? "content-action-layout" : "flex flex-col overflow-hidden",
          read(props.class),
        )
      }
      data-action-placement={inline ? "above" : undefined}
      data-testid={props.testID}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the picture takes pointer gestures directly */}
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: named only while it is an image */}
      <div
        ref={(box) => {
          gestures.set(
            attachMediaGestures(box, {
              size: () => read(props.contentSize),
              fit: props.fit,
              limits: { minScale, maxScale },
              wheel: props.wheelActivation ?? "modifier",
              onTouch: () => touched.set(true),
              onOutside: props.onPressOutsideContent && (() => props.onPressOutsideContent?.()),
            }),
          );
          onCleanup(() => gestures.set(null));
        }}
        onDoubleClick={() => untrack(gestures)?.refit()}
        role={() => (label() ? "img" : undefined)}
        aria-label={label}
        data-testid={props.testID && `${props.testID}-canvas`}
        class={cn(
          "grid touch-none place-items-center overflow-hidden select-none",
          dock ? "min-h-0 flex-1" : inline ? "row-start-2 rounded-b-md" : "absolute inset-0",
        )}
        style={() => ({
          cursor: scale() <= 1 ? "default" : gestures()?.dragging() ? "grabbing" : "grab",
          height: inline ? `${read(inlineHeight)}px` : undefined,
        })}
      >
        <div
          class="shrink-0 origin-center"
          style={() => {
            const fitted = gestures()?.fitted();
            const { x, y, scale } = gestures()?.transform() ?? { x: 0, y: 0, scale: 1 };
            return {
              width: `${fitted?.width ?? 0}px`,
              height: `${fitted?.height ?? 0}px`,
              transform: `translate3d(${x}px, ${y}px, 0) scale(${scale})`,
            };
          }}
        >
          {props.children}
        </div>
      </div>
      {inline || dock ? toolbar : <div class="absolute top-0 right-0 z-1 h-12 w-50">{toolbar}</div>}
    </div>
  );
}

/** A picture's size when it has none of its own, as an SVG without one is drawn. */
const UNSIZED = { width: 300, height: 150 };

/**
 * An image in a {@link ZoomableViewport}, measured first unless its size is given, and kept
 * transparent until it has painted, so it never shows at a wrong size. A failure to load or
 * measure it is reported through `onError`.
 */
export function ZoomableImage(
  props: Shared & {
    uri: string;
    contentSize?: Size;
    onLoad?(image: HTMLImageElement): void;
    onError?(): void;
  },
): Child {
  const testID = props.testID ?? "zoomable-image";
  const measured = signal<Size | undefined>(props.contentSize);
  const painted = signal(false);
  if (!props.contentSize) {
    let gone = false;
    onCleanup(() => {
      gone = true;
    });
    naturalImageSize(props.uri, undefined, UNSIZED).then(
      (size) => {
        if (!gone) measured.set(size);
      },
      () => {
        if (!gone) props.onError?.();
      },
    );
  }
  return (
    <Show
      when={measured}
      fallback={
        <div class={cn("flex min-h-0 flex-1 flex-col", read(props.class))} data-testid={testID} />
      }
    >
      {(size) => (
        <ZoomableViewport
          {...props}
          class={() => cn(read(props.class), !painted() && "opacity-0")}
          contentSize={size}
          minScale={props.minScale ?? 1}
          testID={testID}
          wheelActivation={props.wheelActivation ?? "always"}
        >
          <img
            alt=""
            draggable={false}
            data-testid={`${testID}-image`}
            class="size-full object-contain"
            onLoad={(event) => {
              painted.set(true);
              props.onLoad?.(event.currentTarget);
            }}
            onError={() => props.onError?.()}
            src={props.uri}
          />
        </ZoomableViewport>
      )}
    </Show>
  );
}
