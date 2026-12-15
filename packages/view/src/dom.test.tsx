import { createContext, element, For, mount, Portal, readContext, Show } from "./dom";
import { batch, computed, effect, onCleanup, signal } from "./reactive";

afterEach(() => {
  document.body.innerHTML = "";
});

function host(): HTMLDivElement {
  const container = document.createElement("div");
  document.body.append(container);
  return container;
}

test("JSX makes elements with attributes, properties, styles and listeners", () => {
  const clicks: string[] = [];
  const container = host();
  mount(
    <button
      type="button"
      class="primary"
      disabled={false}
      tabIndex={-1}
      aria-expanded={true}
      data-state="open"
      style={{ marginTop: "4px", "--gap": "2px" }}
      onClick={(event) => clicks.push(event.currentTarget.type)}
    >
      Save
    </button>,
    container,
  );
  const button = container.querySelector("button") as HTMLButtonElement;
  expect(button.className).toBe("primary");
  expect(button.disabled).toBe(false);
  expect(button.tabIndex).toBe(-1);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(button.dataset.state).toBe("open");
  expect(button.style.marginTop).toBe("4px");
  expect(button.style.getPropertyValue("--gap")).toBe("2px");
  button.click();
  expect(clicks).toEqual(["button"]);
  expect(button.textContent).toBe("Save");
});

test("accessors keep attributes and text current", () => {
  const label = signal("one");
  const busy = signal(false);
  const container = host();
  mount(
    <p class={() => (busy() ? "busy" : "idle")} aria-busy={() => busy()}>
      {label}
    </p>,
    container,
  );
  const paragraph = container.querySelector("p") as HTMLParagraphElement;
  const text = paragraph.firstChild?.nextSibling;
  label.set("two");
  busy.set(true);
  expect(paragraph.textContent).toBe("two");
  expect(paragraph.className).toBe("busy");
  expect(paragraph.getAttribute("aria-busy")).toBe("true");
  // Text updates in place rather than replacing the node.
  expect(paragraph.firstChild?.nextSibling).toBe(text);
});

test("SVG children are made in the SVG namespace", () => {
  const container = host();
  mount(
    <svg viewBox="0 0 24 24" stroke-width="2" aria-hidden="true">
      <path d="M0 0" />
    </svg>,
    container,
  );
  const path = container.querySelector("path") as SVGPathElement;
  expect(path.namespaceURI).toBe("http://www.w3.org/2000/svg");
  expect(container.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 24 24");
  expect(container.querySelector("svg")?.getAttribute("stroke-width")).toBe("2");
});

test("Show swaps its children only when its condition flips, disposing what it hid", () => {
  const user = signal<{ name: string } | null>(null);
  const log: string[] = [];
  function Greeting(props: { name: () => string }) {
    onCleanup(() => log.push("gone"));
    return <b>{() => props.name()}</b>;
  }
  const container = host();
  mount(
    <div>
      <Show when={user} fallback={<i>nobody</i>}>
        {(current) => <Greeting name={() => current().name} />}
      </Show>
    </div>,
    container,
  );
  expect(container.textContent).toBe("nobody");
  user.set({ name: "Ada" });
  const bold = container.querySelector("b");
  user.set({ name: "Grace" });
  expect(container.querySelector("b")).toBe(bold);
  expect(container.textContent).toBe("Grace");
  user.set(null);
  expect(container.textContent).toBe("nobody");
  expect(log).toEqual(["gone"]);
});

test("Show removes its children before they can read data cleared in the same batch", () => {
  const value = signal<{ label: string } | undefined>({ label: "retained" });
  const leafChange = signal(0);
  const container = host();
  mount(
    <Show when={value}>{(shown) => <b>{() => `${leafChange()}: ${shown().label}`}</b>}</Show>,
    container,
  );
  expect(container.textContent).toBe("0: retained");

  batch(() => {
    leafChange.set(1);
    value.set(undefined);
  });
  expect(container.textContent).toBe("");
});

test("For reconciles before row effects read the new layout with a row's old position", () => {
  type Lane = "live" | "history";
  const live = signal(true);
  const leafChange = signal(0);
  const entries = computed<{ id: string; lane: Lane }[]>(() => [
    { id: "answer", lane: live() ? "live" : "history" },
  ]);
  const label = computed<Partial<Record<Lane, string>>>(() =>
    live() ? { live: "draft" } : { history: "finished" },
  );
  const container = host();
  mount(
    <For each={entries} keyBy={(row) => row.id}>
      {(row) => (
        <b>
          {() => {
            const text = label()[row().lane];
            if (text === undefined) throw new Error("Row still in the old lane");
            return `${leafChange()}: ${text}`;
          }}
        </b>
      )}
    </For>,
    container,
  );
  const answer = container.querySelector("b");
  const settle = signal(false);
  effect(() => {
    if (settle()) live.set(false);
  });

  batch(() => {
    settle.set(true);
    leafChange.set(1);
  });
  expect(container.querySelector("b")).toBe(answer);
  expect(container.textContent).toBe("1: finished");
});

test("For keeps rows by key, updates their items in place and moves them", () => {
  const items = signal([
    { id: 1, label: "a" },
    { id: 2, label: "b" },
    { id: 3, label: "c" },
  ]);
  const created: number[] = [];
  const disposed: number[] = [];
  const container = host();
  mount(
    <ul>
      <For each={items} keyBy={(item) => item.id} fallback={<li>empty</li>}>
        {(item, index) => {
          const id = item().id;
          created.push(id);
          onCleanup(() => disposed.push(id));
          return <li data-id={id}>{() => `${index()}:${item().label}`}</li>;
        }}
      </For>
    </ul>,
    container,
  );
  const rows = () => [...container.querySelectorAll("li")];
  const second = rows()[1];
  items.set([
    { id: 3, label: "c" },
    { id: 2, label: "B" },
    { id: 4, label: "d" },
  ]);
  expect(rows().map((row) => row.textContent)).toEqual(["0:c", "1:B", "2:d"]);
  expect(rows()[1]).toBe(second);
  expect(created).toEqual([1, 2, 3, 4]);
  expect(disposed).toEqual([1]);
  items.set([]);
  expect(rows().map((row) => row.textContent)).toEqual(["empty"]);
  items.set([{ id: 5, label: "e" }]);
  expect(rows().map((row) => row.textContent)).toEqual(["0:e"]);
});

test("For leaves rows in place when inserting or promoting another row", () => {
  const items = signal(["c", "d"]);
  const container = host();
  mount(
    <ul>
      <For each={items}>{(item) => <li>{item()}</li>}</For>
    </ul>,
    container,
  );
  const list = container.querySelector("ul") as HTMLUListElement;
  const shown = [...list.children];
  const removed: Node[] = [];
  const watch = new MutationObserver((records) => {
    for (const record of records) removed.push(...record.removedNodes);
  });
  watch.observe(list, { childList: true });
  const removedRows = () => {
    for (const record of watch.takeRecords()) removed.push(...record.removedNodes);
    return removed.splice(0).filter((node) => node instanceof Element);
  };
  items.set(["a", "b", "c", "x", "d", "e"]);
  expect(list.textContent).toBe("abcxde");
  expect(removedRows()).toEqual([]);
  const promoted = list.lastElementChild;
  items.set(["e", "a", "b", "c", "x", "d"]);
  expect(list.textContent).toBe("eabcxd");
  expect(removedRows()).toEqual([promoted]);
  expect(list.firstElementChild).toBe(promoted);
  // Move a block in the other direction while removing one row and adding another.
  items.set(["b", "c", "f", "d", "e", "a"]);
  expect(list.textContent).toBe("bcfdea");
  expect(
    removedRows()
      .map((node) => node.textContent)
      .sort(),
  ).toEqual(["a", "e", "x"]);
  expect(list.children[1]).toBe(shown[0]);
  expect(list.children[3]).toBe(shown[1]);
  watch.disconnect();
});

test("a row's nested dynamic content moves with the row", () => {
  const items = signal(["a", "b"]);
  const extra = signal(false);
  const container = host();
  mount(
    <div>
      <For each={items}>
        {(item) => (
          <>
            <span>{item()}</span>
            {() => (extra() ? <em>{item()}!</em> : null)}
          </>
        )}
      </For>
    </div>,
    container,
  );
  extra.set(true);
  items.set(["b", "a"]);
  expect(container.textContent).toBe("bb!aa!");
});

test("context reaches descendants rendered inside the provider", () => {
  const Theme = createContext("light");
  function Leaf() {
    return <span>{readContext(Theme)}</span>;
  }
  const container = host();
  mount(
    <div>
      <Leaf />
      <Theme.Provider value="dark">
        <section>
          <Leaf />
        </section>
      </Theme.Provider>
    </div>,
    container,
  );
  expect([...container.querySelectorAll("span")].map((span) => span.textContent)).toEqual([
    "light",
    "dark",
  ]);
});

test("Portal renders elsewhere and leaves with its scope", () => {
  const open = signal(true);
  const container = host();
  mount(
    <div>
      <Show when={open}>
        <Portal>
          <aside>layer</aside>
        </Portal>
      </Show>
    </div>,
    container,
  );
  expect(document.body.querySelector("aside")?.parentElement).toBe(document.body);
  open.set(false);
  expect(document.body.querySelector("aside")).toBeNull();
});

test("mount returns a dispose that removes the DOM and stops effects", () => {
  const count = signal(0);
  let runs = 0;
  const container = host();
  const dispose = mount(() => {
    runs++;
    return <span>{count()}</span>;
  }, container);
  count.set(1);
  dispose();
  count.set(2);
  expect(container.childNodes.length).toBe(0);
  expect(runs).toBe(2);
});

test("element makes one node for code that needs it", () => {
  const node = element<HTMLInputElement>(<input value="x" readOnly />);
  expect(node.value).toBe("x");
  expect(node.readOnly).toBe(true);
});

test("a select's value applies after its options exist", () => {
  const container = host();
  mount(
    <select value="b">
      <option value="a">A</option>
      <option value="b">B</option>
    </select>,
    container,
  );
  expect((container.querySelector("select") as HTMLSelectElement).value).toBe("b");
});

test("enumerated attributes write their word for false instead of dropping it", () => {
  const container = host();
  mount(<input spellcheck={false} autocorrect="off" draggable={true} />, container);
  const input = container.querySelector("input") as HTMLInputElement;
  expect(input.getAttribute("spellcheck")).toBe("false");
  expect(input.getAttribute("autocorrect")).toBe("off");
  expect(input.getAttribute("draggable")).toBe("true");
});
