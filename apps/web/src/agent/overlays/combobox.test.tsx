// @vitest-environment jsdom
import { overlayOpen } from "@stoa/agent-core/overlays";
import { type Child, signal } from "@stoa/view";
import { expect, test, vi } from "vitest";
import { mountView, settle } from "../test-kit";
import {
  Combobox,
  type ComboboxHeader,
  ComboboxItem,
  type ComboboxOption,
  type ComboboxProps,
  ComboboxTrigger,
  ComboboxTriggerMeasure,
} from "./combobox";

const screen = vi.hoisted(() => ({ setCompact: (_compact: boolean) => {} }));
vi.mock("@stoa/agent-core/constants/layout", async () => {
  const { signal } = await import("@stoa/view");
  const compact = signal(false);
  screen.setCompact = compact.set;
  return { isNarrowWindow: compact };
});

const MODES: ComboboxOption[] = [
  { id: "default", label: "Default" },
  { id: "full-access", label: "Full access", description: "모든 도구" },
];

async function frames() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await settle();
}

const LONG_LIST = [
  ...MODES,
  ...["Plan", "Read only", "Edit", "Review", "Auto"].map((label) => ({ id: label, label })),
];

const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const names = () => options().map((element) => element.getAttribute("aria-label"));
const option = (name: string) => options().find((row) => row.getAttribute("aria-label") === name);
const field = () => document.querySelector<HTMLInputElement>("input[placeholder]");
const control = () => document.querySelector<HTMLButtonElement>("[data-control]");
const key = (target: Element | null, name: string) =>
  target?.dispatchEvent(
    new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
  );

function type(text: string) {
  const input = field() as HTMLInputElement;
  input.value = text;
  input.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
}

/** A control and its list, opened and closed by their owner as the Composer's are. */
function picker(
  props: Partial<Omit<ComboboxProps, "children">> & { children?: Child; open?: boolean } = {},
) {
  const open = signal(props.open ?? false);
  const value = signal("default");
  const chosen: string[] = [];
  const asked: boolean[] = [];
  let anchor: HTMLElement | null = null;
  const view = mountView(
    () => (
      <div>
        <ComboboxTrigger
          open={open}
          accessibilityLabel="에이전트 모드 선택"
          onPress={() => open.set(!open.peek())}
          ref={(element) => {
            anchor = element;
            element.setAttribute("data-control", "");
          }}
        >
          {value}
        </ComboboxTrigger>
        <Combobox
          options={MODES}
          {...props}
          value={value}
          onSelect={(id) => {
            value.set(id);
            chosen.push(id);
          }}
          open={open}
          onOpenChange={(next) => {
            asked.push(next);
            open.set(next);
          }}
          anchor={() => anchor}
        />
      </div>
    ),
    {},
  );
  return { view, open, chosen, asked };
}

test("a control opens its list of options named by their labels, the chosen one checked", async () => {
  picker();
  expect(control()?.getAttribute("aria-expanded")).toBe("false");
  control()?.click();
  await frames();
  expect(control()?.getAttribute("aria-expanded")).toBe("true");
  expect(names()).toEqual(["Default", "Full access"]);
  expect(option("Full access")?.textContent).toContain("모든 도구");
  expect(option("Default")?.getAttribute("aria-selected")).toBe("true");
  expect(option("Default")?.querySelector("svg")).not.toBeNull();
  expect(option("Full access")?.querySelector("svg")).toBeNull();
  expect(overlayOpen()).toBe(true);
});

test("the search field takes the cursor, filters as the user types and Enter picks the first match", async () => {
  const { chosen, open } = picker({ open: true, options: LONG_LIST, placeholder: "모드 검색..." });
  await frames();
  expect(field()?.placeholder).toBe("모드 검색...");
  expect(document.activeElement).toBe(field());
  type("full");
  expect(names()).toEqual(["Full access"]);
  key(field(), "Enter");
  expect(chosen).toEqual(["full-access"]);
  expect(open()).toBe(false);
  await frames();
  expect(options()).toEqual([]);
});

test("a list without search takes the keys itself, starting from the chosen option", async () => {
  const { chosen } = picker({ searchable: false });
  control()?.click();
  await frames();
  expect(field()).toBeNull();
  const list = document.querySelector('[role="listbox"]');
  expect(document.activeElement).toBe(list);
  expect(option("Default")?.hasAttribute("data-highlighted")).toBe(true);
  key(list, "ArrowDown");
  key(list, "Enter");
  expect(chosen).toEqual(["full-access"]);
});

test("Escape closes the list without a choice and gives focus back to the control", async () => {
  const { chosen, asked } = picker();
  control()?.focus();
  control()?.click();
  await frames();
  key(document.activeElement, "Escape");
  await frames();
  expect(asked).toEqual([false]);
  expect(chosen).toEqual([]);
  expect(document.activeElement).toBe(control());
});

test("pressing the chosen option picks it again and closes the list once", async () => {
  const { chosen, asked } = picker({ open: true });
  await frames();
  option("Default")?.click();
  expect(chosen).toEqual(["default"]);
  expect(asked).toEqual([false]);
});

test("a press on the list's own control closes it through the control, not as a press outside", async () => {
  const { asked, open } = picker();
  control()?.click();
  await frames();
  control()?.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }),
  );
  control()?.click();
  expect(asked).toEqual([]);
  expect(open()).toBe(false);
});

test("a caller that answers the search hears the query and its options stay as given", async () => {
  const queries: string[] = [];
  picker({
    open: true,
    searchable: true,
    remoteSearch: true,
    onQueryChange: (query) => queries.push(query),
  });
  await frames();
  type("zz");
  expect(queries.at(-1)).toBe("zz");
  expect(names()).toEqual(["Default", "Full access"]);
});

test("an option's own content sits in its row, and a list with no match says so", async () => {
  picker({
    open: true,
    options: LONG_LIST,
    emptyText: "맞는 모드가 없습니다",
    renderOption: (choice, selected) => (
      <ComboboxItem
        label={() => `${choice().label}${selected() ? " ✓" : ""}`}
        leadingSlot={<i />}
      />
    ),
  });
  await frames();
  expect(option("Default")?.textContent).toBe("Default ✓");
  type("없는 모드");
  expect(options()).toEqual([]);
  expect(document.body.textContent).toContain("맞는 모드가 없습니다");
});

test("a header's search hands its query to the caller, and its way back and mark sit above it", async () => {
  const queries: string[] = [];
  const back = vi.fn();
  const header: ComboboxHeader = {
    title: "codex",
    back: { onPress: back, accessibilityLabel: "뒤로" },
    leading: <i data-mark="" />,
    search: { placeholder: "모델 검색...", onChange: (query) => queries.push(query) },
  };
  picker({ open: true, header });
  await frames();
  expect(document.body.textContent).toContain("codex");
  expect(document.querySelector("[data-mark]")).not.toBeNull();
  expect(field()?.placeholder).toBe("모델 검색...");
  type("5.3");
  expect(queries.at(-1)).toBe("5.3");
  // The caller filters: every option stays.
  expect(names()).toEqual(["Default", "Full access"]);
  document.querySelector<HTMLButtonElement>('[aria-label="뒤로"]')?.click();
  expect(back).toHaveBeenCalledTimes(1);
});

test("the caller's own content takes the options' place, with the footer under it", async () => {
  picker({ open: true, children: <p>모델 목록</p>, footer: <p>목록 아래 설정</p> });
  await frames();
  expect(document.body.textContent).toContain("모델 목록");
  expect(document.body.textContent).toContain("목록 아래 설정");
  expect(options()).toEqual([]);
});

test("on a compact screen a short list is a bottom sheet with its title and close button", async () => {
  screen.setCompact(true);
  try {
    const { chosen, asked } = picker({ title: "모드" });
    const outside = document.createElement("textarea");
    document.body.append(outside);
    outside.focus();
    control()?.click();
    await frames();
    // The list opens without bringing up an on-screen keyboard.
    expect(document.activeElement).not.toBe(outside);
    expect(document.activeElement?.role).toBe("listbox");
    const sheet = document.querySelector('[data-slot="drawer-content"]') as HTMLElement;
    expect(sheet.querySelector('[data-slot="drawer-title"]')?.textContent).toBe("모드");
    expect(sheet.querySelector('[data-slot="drawer-close"]')).not.toBeNull();
    expect(field()).toBeNull();
    option("Full access")?.click();
    expect(chosen).toEqual(["full-access"]);
    expect(asked).toEqual([false]);
  } finally {
    screen.setCompact(false);
  }
});

test("a list closes when its Pane leaves the screen, and tells its owner", async () => {
  const { view, asked } = picker({ open: true });
  await frames();
  view.active.set(false);
  await frames();
  expect(asked).toEqual([false]);
  expect(options()).toEqual([]);
  expect(overlayOpen()).toBe(false);
});

test("a disabled control takes no press and says so", () => {
  const pressed = vi.fn();
  mountView(
    () => (
      <ComboboxTrigger disabled onPress={pressed} accessibilityLabel="모드">
        모드
      </ComboboxTrigger>
    ),
    {},
  );
  const button = document.querySelector("button") as HTMLButtonElement;
  expect(button.getAttribute("aria-disabled")).toBe("true");
  button.click();
  expect(pressed).not.toHaveBeenCalled();
});

test("the measuring copy of a control takes no input and is hidden from assistive technology", () => {
  const view = mountView(
    () => (
      <ComboboxTriggerMeasure>
        <span>GPT-5.4 High</span>
      </ComboboxTriggerMeasure>
    ),
    {},
  );
  const copy = view.container.firstElementChild as HTMLElement;
  expect(copy.getAttribute("aria-hidden")).toBe("true");
  expect(copy.hasAttribute("inert")).toBe(true);
  expect(view.container.querySelector("button")).toBeNull();
});
