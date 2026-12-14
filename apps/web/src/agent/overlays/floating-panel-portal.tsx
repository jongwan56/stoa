/**
 * Each Pane has a layer over its content for the panels that float in it, such as the composer's
 * suggestions, so they stay inside their Pane, a split or nested one included. The layer takes no
 * presses itself; what is drawn in it does.
 */
import {
  type Accessor,
  type Child,
  createContext,
  Portal,
  readContext,
  Show,
  signal,
} from "@stoa/view";

/** The Pane's floating layer, once it is drawn. */
export const FloatingLayer = createContext<Accessor<HTMLElement | null>>(
  () => null,
  "pane-floating-layer",
);

export const FLOATING_LAYER_CLASS = "pointer-events-none absolute inset-0 *:pointer-events-auto";

/** Draws `children` and, over them, the layer the panels floating inside them go to. */
export function FloatingPanelLayer(props: { children: Child }): Child {
  const layer = signal<HTMLElement | null>(null);
  return (
    <FloatingLayer.Provider value={layer}>
      {props.children}
      <div
        ref={(element) => layer.set(element)}
        class={FLOATING_LAYER_CLASS}
        data-floating-panel-layer=""
      />
    </FloatingLayer.Provider>
  );
}

/** Draws `children` in the Pane's floating layer; outside a Pane, nowhere. */
export function FloatingPanelPortal(props: { children: Child }): Child {
  const layer = readContext(FloatingLayer);
  return (
    <Show when={layer}>{(element) => <Portal mount={element()}>{props.children}</Portal>}</Show>
  );
}
