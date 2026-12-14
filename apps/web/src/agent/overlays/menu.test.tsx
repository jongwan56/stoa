// @vitest-environment jsdom
import { overlayOpen } from "@stoa/agent-core/overlays";
import { signal } from "@stoa/view";
import { expect, test, vi } from "vitest";
import { mountView, settle } from "../test-kit";
import { DropdownTrigger } from "./dropdown-trigger";
import {
  ContextMenu,
  ContextMenuTrigger,
  Menu,
  MenuContent,
  MenuItem,
  MenuRow,
  MenuSeparator,
  MenuTrigger,
} from "./menu";

/** Whether the screen is compact, as the Pane's layout reports it. */
const screen = vi.hoisted(() => ({ setCompact: (_compact: boolean) => {} }));
vi.mock("@stoa/agent-core/constants/layout", async () => {
  const { signal } = await import("@stoa/view");
  const compact = signal(false);
  screen.setCompact = compact.set;
  return { isNarrowWindow: compact };
});
const compact = (value: boolean) => screen.setCompact(value);

/** Waits for the frames a menu takes to place itself and focus its first item. */
async function frames() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await settle();
}

const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const item = (name: string) => items().find((element) => element.textContent === name);
const trigger = () => document.querySelector<HTMLButtonElement>("[data-trigger]");

function press(element: Element | null | undefined) {
  element?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  element?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
}

const key = (target: Element | null, name: string) =>
  target?.dispatchEvent(
    new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
  );

/** A menu opened from a Pane button with `items` in it. */
function AttachMenu(props: {
  open?: () => boolean;
  onOpenChange?: (open: boolean) => void;
  compactMode?: "sheet" | "popover";
  children: unknown;
}) {
  return (
    <Menu open={props.open} onOpenChange={props.onOpenChange} compactMode={props.compactMode}>
      <MenuTrigger>
        {(trigger) => (
          <button type="button" data-trigger="" {...trigger}>
            첨부
          </button>
        )}
      </MenuTrigger>
      <MenuContent sheetTitle="첨부 추가" testID="attach-menu">
        {props.children as never}
      </MenuContent>
    </Menu>
  );
}

test("its trigger opens the menu on its first item, reads as expanded, and closes it again", async () => {
  mountView(
    () => (
      <AttachMenu>
        <MenuItem>이미지 추가</MenuItem>
        <MenuItem>파일 업로드</MenuItem>
      </AttachMenu>
    ),
    {},
  );
  expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
  press(trigger());
  await frames();
  expect(items().map((element) => element.textContent)).toEqual(["이미지 추가", "파일 업로드"]);
  expect(document.activeElement).toBe(item("이미지 추가"));
  expect(trigger()?.getAttribute("aria-expanded")).toBe("true");
  expect(overlayOpen()).toBe(true);
  press(trigger());
  await frames();
  expect(items()).toEqual([]);
  expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
  expect(overlayOpen()).toBe(false);
});

test("a chosen item runs once and closes the menu, giving focus back to the trigger", async () => {
  const chosen = vi.fn();
  mountView(
    () => (
      <AttachMenu>
        <MenuItem onSelect={chosen}>파일 업로드</MenuItem>
      </AttachMenu>
    ),
    {},
  );
  trigger()?.focus();
  press(trigger());
  await frames();
  key(item("파일 업로드") ?? null, "Enter");
  await frames();
  expect(chosen).toHaveBeenCalledTimes(1);
  expect(items()).toEqual([]);
  expect(document.activeElement).toBe(trigger());
});

test("an item that keeps the menu open runs and leaves it open; Escape then closes it", async () => {
  const chosen = vi.fn();
  mountView(
    () => (
      <AttachMenu>
        <MenuItem onSelect={chosen} closeOnSelect={false}>
          되감기
        </MenuItem>
      </AttachMenu>
    ),
    {},
  );
  press(trigger());
  await frames();
  item("되감기")?.click();
  expect(chosen).toHaveBeenCalledTimes(1);
  expect(item("되감기")).toBeDefined();
  key(document.activeElement, "Escape");
  await frames();
  expect(items()).toEqual([]);
});

test("a menu its owner controls asks to open and opens only when told", async () => {
  const open = signal(false);
  const asked: boolean[] = [];
  mountView(
    () => (
      <AttachMenu open={open} onOpenChange={(next) => asked.push(next)}>
        <MenuItem>파일 업로드</MenuItem>
      </AttachMenu>
    ),
    {},
  );
  press(trigger());
  await frames();
  expect(asked).toEqual([true]);
  expect(items()).toEqual([]);
  open.set(true);
  await frames();
  expect(item("파일 업로드")).toBeDefined();
});

test("a chosen value reads as checked and ends with a check; busy and done items take no press", async () => {
  const pressed = vi.fn();
  mountView(
    () => (
      <AttachMenu>
        <MenuItem selected>전체</MenuItem>
        <MenuItem selected={false}>턴 접기</MenuItem>
        <MenuSeparator />
        <MenuItem status="pending" onSelect={pressed}>
          대화 되감기
        </MenuItem>
        <MenuItem status="success" onSelect={pressed}>
          파일 되감기
        </MenuItem>
      </AttachMenu>
    ),
    {},
  );
  press(trigger());
  await frames();
  expect(item("전체")?.getAttribute("aria-checked")).toBe("true");
  expect(item("전체")?.querySelector("svg")).not.toBeNull();
  expect(item("턴 접기")?.getAttribute("aria-checked")).toBe("false");
  expect(item("턴 접기")?.querySelector("svg")).toBeNull();
  expect(document.querySelector('[data-slot="dropdown-menu-separator"]')).not.toBeNull();
  const busy = item("대화 되감기");
  expect(busy?.querySelector('[role="progressbar"]')).not.toBeNull();
  expect(busy?.getAttribute("aria-disabled")).toBe("true");
  busy?.click();
  item("파일 되감기")?.click();
  expect(pressed).not.toHaveBeenCalled();
  expect(item("파일 되감기")?.className).toContain("text-[var(--success)]");
});

test("opening a menu takes the cursor out of a text field, so an on-screen keyboard goes", async () => {
  mountView(
    () => (
      <div>
        <textarea aria-label="메시지" />
        <AttachMenu>
          <MenuItem>파일 업로드</MenuItem>
        </AttachMenu>
      </div>
    ),
    {},
  );
  const field = document.querySelector("textarea") as HTMLTextAreaElement;
  field.focus();
  trigger()?.click();
  expect(document.activeElement).not.toBe(field);
});

test("a menu closes for good when its Pane leaves the screen, and tells its owner", async () => {
  const asked: boolean[] = [];
  const view = mountView(
    () => (
      <AttachMenu onOpenChange={(next) => asked.push(next)}>
        <MenuItem>파일 업로드</MenuItem>
      </AttachMenu>
    ),
    {},
  );
  press(trigger());
  await frames();
  view.active.set(false);
  await frames();
  expect(asked).toEqual([true, false]);
  expect(items()).toEqual([]);
  view.active.set(true);
  await frames();
  expect(items()).toEqual([]);
});

test("on a compact screen a sheet menu is a bottom sheet under its title with full-width rows", async () => {
  compact(true);
  try {
    const chosen = vi.fn();
    mountView(
      () => (
        <AttachMenu compactMode="sheet">
          <MenuItem onSelect={chosen}>파일 업로드</MenuItem>
          <MenuSeparator />
        </AttachMenu>
      ),
      {},
    );
    press(trigger());
    await frames();
    const sheet = document.querySelector('[data-slot="drawer-content"]') as HTMLElement;
    expect(sheet.dataset.testid).toBe("attach-menu");
    expect(sheet.querySelector('[data-slot="drawer-title"]')?.textContent).toBe("첨부 추가");
    expect(sheet.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("첨부 추가");
    // No close button: the sheet closes by Back, a swipe, the scrim or a choice.
    expect(sheet.querySelector('[data-slot="drawer-close"]')).toBeNull();
    const row = item("파일 업로드") as HTMLElement;
    expect(row.dataset.slot).toBe("button");
    expect(row.className).toContain("min-h-11");
    key(row, "Enter");
    await frames();
    expect(chosen).toHaveBeenCalledTimes(1);
    expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
  } finally {
    compact(false);
  }
});

test("a menu that stays a popover on compact screens stays one", async () => {
  compact(true);
  try {
    mountView(
      () => (
        <AttachMenu>
          <MenuItem>파일 업로드</MenuItem>
        </AttachMenu>
      ),
      {},
    );
    press(trigger());
    await frames();
    expect(document.querySelector('[data-slot="dropdown-menu-content"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
  } finally {
    compact(false);
  }
});

test("a secondary click opens the context menu at its point; a held touch stays the area's", async () => {
  mountView(
    () => (
      <ContextMenu>
        <ContextMenuTrigger>
          {(trigger) => (
            <div data-area="" {...trigger}>
              sample.md
            </div>
          )}
        </ContextMenuTrigger>
        <MenuContent>
          <MenuItem>새 파일</MenuItem>
          <MenuItem>삭제</MenuItem>
        </MenuContent>
      </ContextMenu>
    ),
    {},
  );
  const area = document.querySelector("[data-area]") as HTMLElement;
  vi.useFakeTimers();
  try {
    area.dispatchEvent(
      new TouchEvent("touchstart", {
        bubbles: true,
        touches: [{ clientX: 5, clientY: 5 } as Touch],
      }),
    );
    vi.advanceTimersByTime(800);
  } finally {
    vi.useRealTimers();
  }
  expect(items()).toEqual([]);
  const opened = area.dispatchEvent(
    new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 30 }),
  );
  expect(opened).toBe(false);
  await frames();
  expect(document.activeElement).toBe(item("새 파일"));
});

test("a row the caller draws is chosen like an item and knows when the pointer is on it", async () => {
  const chosen = vi.fn();
  mountView(
    () => (
      <AttachMenu>
        <MenuRow accessibilityLabel="키보드 레이아웃 분석" onSelect={chosen}>
          {({ active }) => <span>{() => (active() ? "보관 단추" : "키보드 레이아웃 분석")}</span>}
        </MenuRow>
      </AttachMenu>
    ),
    {},
  );
  press(trigger());
  await frames();
  const row = items()[0] as HTMLElement;
  expect(row.getAttribute("aria-label")).toBe("키보드 레이아웃 분석");
  row.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
  expect(row.textContent).toBe("보관 단추");
  row.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
  expect(row.textContent).toBe("키보드 레이아웃 분석");
  row.click();
  expect(chosen).toHaveBeenCalledTimes(1);
});

test("a select-style trigger names its choice and opens its menu on ArrowDown", async () => {
  mountView(
    () => (
      <Menu>
        <DropdownTrigger accessibilityLabel="채팅 표시: 턴 접기">턴 접기</DropdownTrigger>
        <MenuContent align="end" width={220}>
          <MenuItem>전체</MenuItem>
          <MenuItem selected>턴 접기</MenuItem>
        </MenuContent>
      </Menu>
    ),
    {},
  );
  const button = document.querySelector("button") as HTMLButtonElement;
  expect(button.classList.contains("touch:[--button-size:var(--size-touch-target)]")).toBe(true);
  expect(button.getAttribute("aria-haspopup")).toBe("menu");
  expect(button.getAttribute("aria-label")).toBe("채팅 표시: 턴 접기");
  expect(button.querySelector(".lucide-chevron-down")).not.toBeNull();
  key(button, "ArrowDown");
  await frames();
  expect(button.getAttribute("aria-expanded")).toBe("true");
  const menu = document.querySelector('[role="menu"]') as HTMLElement;
  expect(menu.style.width).toBe("220px");
  expect(menu.style.minWidth).toBe("180px");
  expect(document.activeElement).toBe(item("전체"));
});
