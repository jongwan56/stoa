/**
 * Helpers for Agent Pane view tests in jsdom. `mountView` mounts a view the way a Pane does, under
 * the surface activity and Tab retention the Pane passes on, with its props in a signal the test
 * can change. `paneModel` gives a view the state of a connected Pane. Every
 * view mounted and every model made here is disposed, and the document cleared, after each test.
 * The row, event, agent and client builders come from the Agent core so its tests share them.
 */

import { type PaneFixture, paneModelFixture } from "@stoa/agent-core/pane-fixtures";
import type { PaneModel } from "@stoa/agent-core/pane-model";
import { type Accessor, type Child, mount, type Signal, signal } from "@stoa/view";
import { afterEach } from "vitest";
import { TabRetentionContext } from "@/ui/app-context";
import { SurfaceActivity } from "@/ui/surface";

export {
  agentFixture,
  agentReport,
  clientFixture,
  FIXTURE_PANE,
  fixtureServer,
} from "@stoa/agent-core/pane-fixtures";
export {
  events,
  FIXTURE_TIME,
  fixtureTime,
  rowIds,
  rows,
  shellDetail,
} from "@stoa/agent-core/transcript-fixtures";

const mounted = new Set<() => void>();
const models = new Set<PaneModel>();

afterEach(() => {
  for (const unmount of mounted) unmount();
  mounted.clear();
  for (const model of models) model.dispose();
  models.clear();
  document.body.replaceChildren();
  document.documentElement.classList.remove("dark");
});

export interface MountedView<P> {
  container: HTMLElement;
  /** The props the view reads; `set` redraws it in place. */
  props: Signal<P>;
  /** Whether the Pane is the one shown (a retained Tab that is not active is hidden). */
  active: Signal<boolean>;
  /** Client work the view reported in flight, by Pane id, keeping a hidden Tab mounted. */
  busy: ReadonlyMap<string, boolean>;
  unmount(): void;
}

/** Mounts `view` with `props` in a fresh container on the document. */
export function mountView<P>(
  view: (props: Accessor<P>) => Child,
  props: P,
  options: { active?: boolean } = {},
): MountedView<P> {
  const container = document.createElement("div");
  document.body.append(container);
  const state = signal(props, { equals: false });
  const active = signal(options.active ?? true);
  const busy = new Map<string, boolean>();
  const View = () => view(state);
  const dispose = mount(
    <SurfaceActivity.Provider value={active}>
      <TabRetentionContext.Provider value={(paneId, isBusy) => busy.set(paneId, isBusy)}>
        <View />
      </TabRetentionContext.Provider>
    </SurfaceActivity.Provider>,
    container,
  );
  const unmount = () => {
    if (!mounted.delete(unmount)) return;
    dispose();
    container.remove();
  };
  mounted.add(unmount);
  return { container, props: state, active, busy, unmount };
}

/**
 * A connected Pane's model: its agent (an idle Codex agent unless `fixture.agent` says otherwise),
 * the conversation `fixture.rows` and a client that answers only the methods `fixture.client` has.
 */
export function paneModel(fixture?: PaneFixture): PaneModel {
  const model = paneModelFixture(fixture);
  models.add(model);
  return model;
}

/** The text of each element under `root` that matches `selector`, in document order. */
export function texts(root: ParentNode, selector: string): (string | null)[] {
  return [...root.querySelectorAll(selector)].map((element) => element.textContent);
}

/** Waits for timers and animation frames already queued, such as a theme change's redraw. */
export function settle(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
