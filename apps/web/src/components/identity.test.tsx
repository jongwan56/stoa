// @vitest-environment jsdom
import { For, mount } from "@stoa/view";
import { expect, test, vi } from "vitest";
import { api, type IdentityView } from "../api";
import { ItemTitleButton } from "../workspace-shell/item-command-menu";
import { type ItemCommandContext, ItemCommandsContext } from "../workspace-shell/item-commands";
import {
  IdentityLabel,
  IdentityProvider,
  type IdentityStore,
  identities,
  identityStore,
} from "./identity";

const frames = () => new Promise((resolve) => setTimeout(resolve, 20));

test("manual title stays visible over the agent title and background description updates", async () => {
  vi.useFakeTimers();
  const rows: [IdentityView] = [
    {
      id: "workspace",
      title: "AI title",
      manualTitle: "My title",
      nativeTitle: "An earlier Agent title",
      nativeTitleNamed: true,
      description: "First description",
      revision: 1,
    },
  ];
  const request = vi.spyOn(api, "identities").mockImplementation(async () => structuredClone(rows));
  const container = document.createElement("div");
  document.body.append(container);
  let store: IdentityStore | null = null;
  function Shell() {
    store = identityStore();
    return (
      <IdentityProvider store={store}>
        <IdentityLabel id="workspace" fallback="Fallback" description />
      </IdentityProvider>
    );
  }
  const unmount = mount(<Shell />, container);
  const announce = async () => {
    (store as IdentityStore | null)?.sync.changed();
    await vi.advanceTimersByTimeAsync(0);
  };
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(container.textContent).toContain("My title");
    expect(container.textContent).toContain("First description");
    expect(container.textContent).not.toContain("An earlier Agent title");
    rows[0].description = "New description";
    await announce();
    expect(container.textContent).toContain("My title");
    expect(container.textContent).toContain("New description");
    rows[0].manualTitle = "";
    await announce();
    expect(container.textContent).toContain("An earlier Agent title");
    expect(container.textContent).not.toContain("My title");
    rows[0].nativeTitle = null;
    await announce();
    expect(container.textContent).toContain("AI title");
    // A hidden page reads nothing, even when told of a change.
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const calls = request.mock.calls.length;
    await announce();
    expect(request).toHaveBeenCalledTimes(calls);
    visibility.mockRestore();
  } finally {
    unmount();
    request.mockRestore();
    vi.useRealTimers();
    container.remove();
  }
});

test.each(["dblclick", "contextmenu"])(
  "%s renames the targeted identity without selecting it",
  async (gesture) => {
    const rows: IdentityView[] = [
      { id: "first", title: "First", manualTitle: "", description: "", revision: 2 },
      { id: "second", title: "Second", manualTitle: "Custom", description: "", revision: 7 },
    ];
    const request = vi.spyOn(api, "identities").mockResolvedValue(rows);
    const rename = vi.spyOn(api, "renameIdentity").mockResolvedValue({ ok: true });
    const select = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    function Rows() {
      const store = identities();
      const context = {
        projection: { tabs: {}, agentStatuses: {} },
        labels: new Map(),
        edit: store.edit,
        titleFor: store.titleFor,
        busy: () => false,
        closing: () => false,
      } as unknown as ItemCommandContext;
      return (
        <ItemCommandsContext.Provider value={() => context}>
          <For each={rows} keyBy={(row) => row.id}>
            {(row) => (
              <ItemTitleButton
                surface="identity-test"
                item={() => ({
                  kind: "workspace",
                  workspace: {
                    id: row().id,
                    name: row().title ?? row().id,
                    revision: 0,
                    daemonId: "host",
                    tabIds: [],
                  },
                })}
                onClick={select}
              >
                <IdentityLabel id={row().id} fallback={row().title ?? row().id} />
              </ItemTitleButton>
            )}
          </For>
        </ItemCommandsContext.Provider>
      );
    }
    const unmount = mount(
      <IdentityProvider>
        <Rows />
      </IdentityProvider>,
      container,
    );
    try {
      await frames();
      const target = container.querySelector('[data-identity-title="second"]');
      if (!target) throw new Error("Missing identity title");
      target.dispatchEvent(
        new MouseEvent(gesture, {
          bubbles: true,
          cancelable: true,
          button: gesture === "contextmenu" ? 2 : 0,
        }),
      );
      await frames();
      if (gesture === "contextmenu") {
        const item = document.querySelector<HTMLElement>('[role="menuitem"]');
        expect(item?.textContent).toBe("이름 변경");
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        item?.click();
        await frames();
      }
      expect(select).not.toHaveBeenCalled();
      expect(document.querySelector<HTMLInputElement>('input[aria-label="제목"]')?.value).toBe(
        "Custom",
      );
      document
        .querySelector("form")
        ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await frames();
      expect(rename).toHaveBeenCalledExactlyOnceWith("second", "Custom", 7);
    } finally {
      unmount();
      request.mockRestore();
      rename.mockRestore();
      container.remove();
      document.body.innerHTML = "";
    }
  },
);

test("identities are read on mount, on connecting and on each announcement, never on a clock", async () => {
  vi.useFakeTimers();
  const rows: [IdentityView] = [
    { id: "pane", title: "First", manualTitle: null, description: "", revision: 0 },
  ];
  const request = vi.spyOn(api, "identities").mockImplementation(async () => structuredClone(rows));
  let store: IdentityStore | null = null;
  function Shell() {
    store = identityStore();
    return (
      <IdentityProvider store={store}>
        <IdentityLabel id="pane" fallback="Fallback" />
      </IdentityProvider>
    );
  }
  const container = document.createElement("div");
  document.body.append(container);
  const unmount = mount(<Shell />, container);
  const settle = () => vi.advanceTimersByTimeAsync(0);
  try {
    await settle();
    expect(container.textContent).toBe("First");
    if (!store) throw new Error("missing identity store");
    const connection = (store as IdentityStore).sync;

    // Before the control connection is up nothing reads on its own.
    rows[0].title = "Second";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(container.textContent).toBe("First");

    // Connecting reads once, covering changes missed while disconnected, then waits.
    connection.connected();
    await settle();
    expect(container.textContent).toBe("Second");
    await settle();
    const connected = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(request).toHaveBeenCalledTimes(connected);

    rows[0].title = "Third";
    connection.changed();
    await settle();
    expect(request).toHaveBeenCalledTimes(connected + 1);
    expect(container.textContent).toBe("Third");
  } finally {
    unmount();
    request.mockRestore();
    vi.useRealTimers();
    container.remove();
  }
});
