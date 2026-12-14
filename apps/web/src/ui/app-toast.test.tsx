// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { expect, test, vi } from "vitest";
import { AppToast, AppToastViewport, appToast } from "./app-toast";
import { Drawer, DrawerContent } from "./drawer";

test("the toast uses the time left after both hover and keyboard focus leave it", () => {
  vi.useFakeTimers();
  const root = document.createElement("div");
  document.body.append(root);
  let unmount = () => {};
  function View() {
    const toast = appToast();
    toast.show("패널 닫음", "되돌리기", vi.fn(), 8_000);
    return (
      <AppToast
        toast={toast.current}
        dismiss={toast.dismiss}
        placement="top"
        setPaused={toast.setPaused}
      />
    );
  }
  try {
    unmount = mount(<View />, root);
    const card = root.querySelector<HTMLElement>('[data-slot="app-toast"]');
    const undo = card?.querySelector("button");
    if (!card || !undo) throw new Error("Missing toast");
    vi.advanceTimersByTime(3_000);
    card.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    vi.advanceTimersByTime(8_000);
    expect(card.isConnected).toBe(true);
    undo.focus();
    card.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    vi.advanceTimersByTime(8_000);
    expect(card.isConnected).toBe(true);
    undo.blur();
    vi.advanceTimersByTime(4_999);
    expect(card.isConnected).toBe(true);
    vi.advanceTimersByTime(1);
    expect(card.isConnected).toBe(false);
  } finally {
    unmount();
    root.remove();
    vi.useRealTimers();
  }
});

test("AppToastViewport stays interactive and focusable above an open modal Drawer without dismissing it", () => {
  const root = document.createElement("div");
  document.body.append(root);
  const onOpenChange = vi.fn();
  const undo = vi.fn();
  let unmount = () => {};
  function View() {
    const toast = appToast();
    toast.show(
      { before: "", subject: "아주 긴 워크스페이스 이름 테스트", after: " 닫음" },
      "되돌리기",
      undo,
      8_000,
    );
    return (
      <>
        <Drawer open onOpenChange={onOpenChange} swipeDirection="left">
          <DrawerContent side="left" showCloseButton={false}>
            <button type="button">드로어 버튼</button>
          </DrawerContent>
        </Drawer>
        <AppToastViewport placement="top">
          <AppToast
            toast={toast.current}
            dismiss={toast.dismiss}
            placement="top"
            setPaused={toast.setPaused}
          />
        </AppToastViewport>
      </>
    );
  }
  try {
    unmount = mount(<View />, root);
    const viewport = document.querySelector<HTMLElement>('[data-slot="app-toast-viewport"]');
    const card = document.querySelector<HTMLElement>('[data-slot="app-toast"]');
    const button = card?.querySelector<HTMLButtonElement>("button");
    if (!viewport || !card || !button) throw new Error("Missing portaled toast");
    expect(viewport.dataset.placement).toBe("top");
    expect(card.querySelector(".truncate")?.textContent).toBe("아주 긴 워크스페이스 이름 테스트");
    expect(card.textContent).toBe("아주 긴 워크스페이스 이름 테스트 닫음되돌리기");

    button.focus();
    expect(document.activeElement).toBe(button);
    const touchDown = new MouseEvent("pointerdown", { bubbles: true, cancelable: true });
    Object.defineProperty(touchDown, "pointerType", { value: "touch" });
    button.dispatchEvent(touchDown);
    button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    button.click();
    expect(undo).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
  } finally {
    unmount();
    root.remove();
  }
});
