// @vitest-environment jsdom
import { type Signal, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mountView, settle } from "../test-kit";

vi.mock("@stoa/agent-core/constants/layout", async () => {
  const { signal } = await import("@stoa/view");
  const compact = signal(false);
  return { compact, isNarrowWindow: () => compact() };
});

const layout = (await import("@stoa/agent-core/constants/layout")) as unknown as {
  compact: Signal<boolean>;
};
const { BottomSheet, ModalSheet } = await import("./sheet");

beforeEach(() => {
  layout.compact.set(false);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Lets the frames a popup takes to place focus and animate pass. */
async function frames() {
  for (let i = 0; i < 3; i++) await new Promise((done) => requestAnimationFrame(done));
  await settle();
}

/** Android's Back as the native shells deliver it; answers whether something took it. */
function back(): boolean {
  const event = new Event("stoa-native-back", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

const dialogs = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
/** The open dialog or drawer whose title reads `name`. */
const titled = (name: string) =>
  dialogs().find((dialog) => {
    const title = dialog.getAttribute("aria-labelledby");
    return title !== null && document.getElementById(title)?.textContent === name;
  });
const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.getAttribute("aria-label") === name || button.textContent === name,
  );

function modelSheet(options: { autoFocus?: boolean; onSearch?: (value: string) => void } = {}) {
  const open = signal(true);
  const close = vi.fn(() => open.set(false));
  const resetKey = signal(1);
  const view = mountView(
    () => (
      <ModalSheet
        open={open}
        onClose={close}
        header={() => ({
          title: "모델 선택",
          search: {
            onChange: options.onSearch ?? (() => {}),
            placeholder: "모델 검색...",
            autoFocus: options.autoFocus,
            resetKey: resetKey(),
          },
        })}
        testID="model-sheet"
      >
        <p>모델 목록</p>
      </ModalSheet>
    ),
    null,
  );
  return { open, close, resetKey, view };
}

const field = () => document.querySelector<HTMLInputElement>('input[placeholder="모델 검색..."]');

test("on a wide screen a sheet is a dialog under its title and search, and its button closes it", async () => {
  const { close } = modelSheet({ autoFocus: true });
  await frames();
  const dialog = titled("모델 선택");
  expect(dialog?.dataset.slot).toBe("dialog-content");
  expect(dialog?.dataset.testid).toBe("model-sheet");
  expect(dialog?.textContent).toContain("모델 목록");
  // Asked to, the search field takes the cursor as the dialog opens.
  expect(document.activeElement).toBe(field());
  buttonNamed("닫기")?.click();
  expect(close).toHaveBeenCalledOnce();
});

test("on a phone-sized screen a sheet is a bottom drawer as tall as its largest height", async () => {
  layout.compact.set(true);
  modelSheet();
  await frames();
  const drawer = titled("모델 선택");
  expect(drawer?.dataset.side).toBe("bottom");
  expect(drawer?.contains(field())).toBe(true);
  // 90% of jsdom's 768px screen, and the 48px the drawer reaches below it.
  expect(drawer?.style.height).toBe(`${Math.round(0.9 * window.innerHeight + 48)}px`);
});

test("the search field passes on what is typed and empties when its key changes", async () => {
  const typed: string[] = [];
  const { resetKey } = modelSheet({ onSearch: (value) => typed.push(value) });
  await frames();
  const input = field() as HTMLInputElement;
  input.value = "gpt";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(typed).toEqual(["gpt"]);
  resetKey.set(2);
  expect(input.value).toBe("");
  // Emptying it is not something the user typed.
  expect(typed).toEqual(["gpt"]);
});

test("a header's way back and mark sit before its title", async () => {
  const back = vi.fn();
  const mark = document.createElement("i");
  mountView(
    () => (
      <ModalSheet
        open
        onClose={() => {}}
        header={{ title: "codex", back: { onPress: back }, leading: mark }}
      >
        <p>모델</p>
      </ModalSheet>
    ),
    null,
  );
  await frames();
  const row = titled("codex")?.querySelector("h2")?.parentElement;
  expect(row?.firstElementChild?.getAttribute("aria-label")).toBe("뒤로");
  expect(row?.children[1]?.contains(mark)).toBe(true);
  buttonNamed("뒤로")?.click();
  expect(back).toHaveBeenCalledOnce();
});

test("a closed dialog gives focus back to what held it as it opened", async () => {
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  const { open } = modelSheet({ autoFocus: true });
  await frames();
  expect(document.activeElement).toBe(field());
  open.set(false);
  await frames();
  expect(document.activeElement).toBe(opener);
});

test("Back closes the sheet opened last, then the one under it, and then leaves Back alone", async () => {
  layout.compact.set(true);
  const closed: string[] = [];
  const lower = signal(true);
  const upper = signal(false);
  mountView(
    () => [
      <BottomSheet
        open={lower}
        onClose={() => {
          closed.push("lower");
          lower.set(false);
        }}
        title="도구 묶음"
      >
        <p>묶음</p>
      </BottomSheet>,
      <BottomSheet
        open={upper}
        onClose={() => {
          closed.push("upper");
          upper.set(false);
        }}
        title="Edit"
      >
        <p>diff</p>
      </BottomSheet>,
    ],
    null,
  );
  await frames();
  upper.set(true);
  await frames();
  expect(back()).toBe(true);
  expect(closed).toEqual(["upper"]);
  expect(back()).toBe(true);
  expect(closed).toEqual(["upper", "lower"]);
  await frames();
  expect(back()).toBe(false);
});

test("a bottom sheet holds its content only while shown and says when it has left", async () => {
  const open = signal(true);
  const left = vi.fn();
  const body = vi.fn();
  mountView(
    () => (
      <BottomSheet
        open={open}
        onClose={() => open.set(false)}
        onClosed={left}
        title="Edit"
        leading={<i data-mark="" />}
        bodyRef={body}
      >
        <p>diff</p>
      </BottomSheet>
    ),
    null,
  );
  await frames();
  const sheet = titled("Edit");
  expect(sheet?.textContent).toContain("diff");
  expect(sheet?.querySelector("[data-mark]")?.parentElement?.getAttribute("aria-hidden")).toBe(
    "true",
  );
  expect(body).toHaveBeenCalledWith(sheet?.querySelector("p")?.parentElement);
  open.set(false);
  await frames();
  expect(document.body.textContent).not.toContain("diff");
  expect(left).toHaveBeenCalledOnce();
});

test("a drawer closed by Escape gives focus back to its opener once it has left, even if moved", async () => {
  layout.compact.set(true);
  const opener = document.createElement("button");
  const composer = document.createElement("textarea");
  document.body.append(opener, composer);
  opener.focus();
  const open = signal(true);
  mountView(
    () => (
      <BottomSheet
        open={open}
        onClose={() => {
          // The caller takes the cursor back as the sheet closes.
          open.set(false);
          composer.focus();
        }}
        title="Edit"
      >
        <p>diff</p>
      </BottomSheet>
    ),
    null,
  );
  await frames();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(document.activeElement).toBe(composer);
  await frames();
  expect(document.activeElement).toBe(opener);
});

test("a drawer a finger closes leaves focus where its caller put it", async () => {
  layout.compact.set(true);
  const opener = document.createElement("button");
  const composer = document.createElement("textarea");
  document.body.append(opener, composer);
  opener.focus();
  const open = signal(true);
  mountView(
    () => (
      <BottomSheet
        open={open}
        onClose={() => {
          open.set(false);
          composer.focus();
        }}
        title="Edit"
      >
        <p>diff</p>
      </BottomSheet>
    ),
    null,
  );
  await frames();
  const close = buttonNamed("닫기") as HTMLButtonElement;
  close.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
  // A tap's click, which a press made.
  close.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  await frames();
  expect(document.activeElement).toBe(composer);
});
