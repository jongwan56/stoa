// @vitest-environment jsdom

import { signal } from "@stoa/view";
import { screen } from "@testing-library/dom";
import { expect, test, vi } from "vitest";
import { Plus } from "@/ui/icons";
import { mountView } from "../test-kit";
import { Button } from "./button";
import { IconButton } from "./icon-button";
import { SegmentedControl } from "./segmented-control";
import { SettingSwitch } from "./switch";

const click = (target: Element, init: MouseEventInit = {}) =>
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, ...init }));

/** Whether `element` has the class `name` itself, not as part of a variant. */
const has = (element: Element, name: string) => element.classList.contains(name);

const point = (target: Element, type: string, pointerType: string) => {
  const event = new MouseEvent(type, { bubbles: false });
  Object.assign(event, { pointerType });
  target.dispatchEvent(event);
};

test("a press runs the button's action and goes no further, nor do its keys", () => {
  const onPress = vi.fn();
  const around = vi.fn();
  mountView(
    () => (
      // biome-ignore lint/a11y/noStaticElementInteractions: stands in for a pressable row around it
      <div onClick={around} onKeyDown={around}>
        <Button onPress={onPress}>다시 시도</Button>
      </div>
    ),
    {},
  );
  const button = screen.getByRole("button", { name: "다시 시도" });
  click(button);
  button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  button.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
  expect(onPress).toHaveBeenCalledTimes(1);
  expect(around).not.toHaveBeenCalled();
  // Another key still reaches the Pane.
  button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(around).toHaveBeenCalledTimes(1);
});

test("a click with Alt held does not press", () => {
  const onPress = vi.fn();
  mountView(() => <Button onPress={onPress}>바꾸기</Button>, {});
  click(screen.getByRole("button", { name: "바꾸기" }), { altKey: true });
  expect(onPress).not.toHaveBeenCalled();
});

test("a disabled button says so and takes no press until it is enabled", () => {
  const onPress = vi.fn();
  const disabled = signal(true);
  mountView(
    () => (
      <Button disabled={disabled} onPress={onPress}>
        바꾸기
      </Button>
    ),
    {},
  );
  const button = screen.getByRole("button", { name: "바꾸기" }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  disabled.set(false);
  expect(button.disabled).toBe(false);
  click(button);
  expect(onPress).toHaveBeenCalledTimes(1);
});

test("an icon alone makes a square button named by its label; beside a label it leads", () => {
  const { container } = mountView(
    () => [
      <Button
        variant="ghost"
        size="sm"
        accessibilityLabel="전체 화면"
        leftIcon={(size) => <Plus size={size} />}
      />,
      <Button leftIcon={(size) => <Plus size={size} />}>새 파일</Button>,
    ],
    {},
  );
  const alone = screen.getByRole("button", { name: "전체 화면" });
  expect(alone.dataset.size).toBe("icon-sm");
  expect(has(alone, "text-muted-foreground")).toBe(true);
  expect(alone.querySelector("svg")?.getAttribute("width")).toBe("14");
  const labelled = screen.getByRole("button", { name: "새 파일" });
  expect(labelled.dataset.size).toBe("default");
  expect(labelled.querySelector('[data-icon="inline-start"] svg')?.getAttribute("width")).toBe(
    "16",
  );
  expect(container.querySelectorAll("button")).toHaveLength(2);
});

test("one line of label ends in an ellipsis", () => {
  mountView(() => <Button numberOfLines={1}>아주 긴 이름</Button>, {});
  const button = screen.getByRole("button", { name: "아주 긴 이름" });
  expect(button.querySelector(".truncate")?.textContent).toBe("아주 긴 이름");
});

test("hover is reported for a mouse or pen, not for a finger", () => {
  const onHoverIn = vi.fn();
  const onHoverOut = vi.fn();
  mountView(
    () => (
      <IconButton label="새 파일" onHoverIn={onHoverIn} onHoverOut={onHoverOut}>
        <Plus size={14} />
      </IconButton>
    ),
    {},
  );
  const button = screen.getByRole("button", { name: "새 파일" });
  point(button, "pointerenter", "touch");
  point(button, "pointerleave", "touch");
  expect(onHoverIn).not.toHaveBeenCalled();
  point(button, "pointerenter", "pen");
  point(button, "pointerleave", "mouse");
  expect(onHoverIn).toHaveBeenCalledTimes(1);
  expect(onHoverOut).toHaveBeenCalledTimes(1);
});

test("an icon action is the 24px row action, grown on touch unless it keeps its size", () => {
  const selected = signal(false);
  mountView(
    () => [
      <IconButton label="숨김 파일" selected={selected}>
        <Plus size={14} />
      </IconButton>,
      <IconButton label="복사" keepSizeOnTouch>
        <Plus size={14} />
      </IconButton>,
    ],
    {},
  );
  const toggle = screen.getByRole("button", { name: "숨김 파일" });
  expect(toggle.dataset.size).toBe("icon-xs");
  expect(has(toggle, "touch:[--button-size:var(--size-touch-target)]")).toBe(true);
  expect(has(toggle, "bg-interactive-selected")).toBe(false);
  selected.set(true);
  expect(has(toggle, "bg-interactive-selected")).toBe(true);
  // The selection is drawn, not announced.
  expect(toggle.hasAttribute("aria-pressed")).toBe(false);
  expect(has(screen.getByRole("button", { name: "복사" }), "touch-hit")).toBe(true);
});

test("the chosen view is pressed; pressing it again changes nothing", () => {
  const value = signal<"preview" | "source">("preview");
  const onValueChange = vi.fn((next: "preview" | "source") => value.set(next));
  mountView(
    () => (
      <SegmentedControl
        value={value}
        onChange={onValueChange}
        segments={[
          { value: "preview", label: "미리보기" },
          { value: "source", label: "소스", testID: "file-mode-source" },
        ]}
      />
    ),
    {},
  );
  const preview = screen.getByRole("button", { name: "미리보기" });
  const source = screen.getByRole("button", { name: "소스" });
  expect(preview.getAttribute("aria-pressed")).toBe("true");
  expect(source.getAttribute("aria-pressed")).toBe("false");
  expect(source.dataset.testid).toBe("file-mode-source");
  click(preview);
  expect(onValueChange).not.toHaveBeenCalled();
  click(source);
  expect(onValueChange).toHaveBeenCalledWith("source");
  expect(source.getAttribute("aria-pressed")).toBe("true");
  expect(has(source, "bg-interactive-selected")).toBe(true);
  expect(has(preview, "bg-interactive-selected")).toBe(false);
});

test("a switch flips its setting without pressing the row around it", () => {
  const value = signal(false);
  const row = vi.fn();
  mountView(
    () => (
      // biome-ignore lint/a11y/noStaticElementInteractions: stands in for a pressable row around it
      <div onClick={row} onKeyDown={row}>
        <SettingSwitch value={value} onChange={(next) => value.set(next)} label="Vim" />
      </div>
    ),
    {},
  );
  const control = screen.getByRole("switch", { name: "Vim" });
  expect(control.getAttribute("aria-checked")).toBe("false");
  click(control);
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(row).not.toHaveBeenCalled();
});

test("a disabled switch does not flip", () => {
  const onValueChange = vi.fn();
  mountView(
    () => <SettingSwitch value={false} disabled onChange={onValueChange} label="Vim" />,
    {},
  );
  click(screen.getByRole("switch", { name: "Vim" }));
  expect(onValueChange).not.toHaveBeenCalled();
});
