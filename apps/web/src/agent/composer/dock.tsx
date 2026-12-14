import { isNarrowWindow } from "@stoa/agent-core/constants/layout";
import { type Accessor, type Child, computed, effect, onCleanup, signal } from "@stoa/view";
import { cn } from "@/lib/utils";

const column = "relative z-0 flex min-h-0 min-w-0 flex-col";

type Frame = { top: number; left: number; width: number; height: number };
type DockLayout = { height?: number; visible?: Frame };

/** The part of `box` inside the browser's visible viewport. */
function visibleFrame(box: DOMRectReadOnly): Frame {
  const visual = window.visualViewport;
  const viewportLeft = visual?.offsetLeft ?? 0;
  const viewportTop = visual?.offsetTop ?? 0;
  const width = visual?.width ?? window.innerWidth;
  const height = visual?.height ?? window.innerHeight;
  const left = Math.max(box.left, viewportLeft);
  const top = Math.max(box.top, viewportTop);
  const right = Math.min(box.right, viewportLeft + width);
  const bottom = Math.min(box.bottom, viewportTop + height);
  return { top, left, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

const sameFrame = (a: Frame | undefined, b: Frame | undefined) =>
  a === b ||
  Boolean(
    a && b && a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height,
  );

const px = (frame: Frame) => ({
  top: `${frame.top}px`,
  left: `${frame.left}px`,
  width: `${frame.width}px`,
  height: `${frame.height}px`,
});

/**
 * The conversation Pane's body around its Composer: the conversation fills the room above the
 * Composer, which takes up to the Pane's height (60% of it on a phone) with 16px under it. Full
 * screen, the same Composer covers the part of the Pane inside the browser's visible viewport as a
 * fixed box, following the viewport as an on-screen keyboard shrinks or moves it.
 */
export function ComposerDock(props: {
  conversation: Child;
  editor: Child;
  overlays?: Child;
  fullscreen: Accessor<boolean>;
}): Child {
  const compact = computed(isNarrowWindow);
  const layout = signal<DockLayout>(
    {},
    { equals: (a, b) => a.height === b.height && sameFrame(a.visible, b.visible) },
  );
  const pane = signal<HTMLDivElement | null>(null);
  effect(() => {
    const fullscreen = props.fullscreen();
    const element = pane();
    if (!element) return;
    const measure = () => {
      const box = element.getBoundingClientRect();
      const last = layout.peek();
      layout.set({
        height: box.height > 0 ? box.height : last.height,
        visible: fullscreen ? visibleFrame(box) : undefined,
      });
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const resized = new ResizeObserver(measure);
      resized.observe(element);
      onCleanup(() => resized.disconnect());
    }
    if (fullscreen) {
      const listeners = new AbortController();
      const options = { passive: true, signal: listeners.signal };
      window.addEventListener("resize", measure, options);
      window.visualViewport?.addEventListener("resize", measure, options);
      window.visualViewport?.addEventListener("scroll", measure, options);
      onCleanup(() => listeners.abort());
    }
  });
  const style = () => {
    const { height, visible } = layout();
    if (props.fullscreen()) return visible ? px(visible) : undefined;
    return height === undefined ? undefined : { maxHeight: `${height * (compact() ? 0.6 : 1)}px` };
  };
  return (
    <div
      ref={(element) => pane.set(element as HTMLDivElement)}
      class={cn(column, "flex-1 overflow-hidden")}
      style={() => {
        const { height } = layout();
        return height === undefined ? undefined : { "--composer-dock-height": `${height}px` };
      }}
    >
      <div class={cn(column, "flex-1 justify-end")}>{props.conversation}</div>
      <div
        class={() => cn(column, props.fullscreen() ? "fixed shrink-0" : "w-full shrink pb-4")}
        style={style}
      >
        {props.editor}
      </div>
      {props.overlays}
    </div>
  );
}
