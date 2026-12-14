// @vitest-environment jsdom
import { screen } from "@testing-library/dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { X } from "@/ui/icons";
import { mountView } from "../test-kit";
import { ZoomableImage, ZoomableViewport } from "./zoomable-viewport";

/** Each observed box reports this size when the test says it was laid out. */
const boxes = new Map<Element, ResizeObserverCallback>();

class SizedBoxes {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element) {
    boxes.set(target, this.callback);
  }
  disconnect() {}
}

function layOut(width: number, height: number) {
  for (const [target, callback] of boxes) {
    target.getBoundingClientRect = () => ({ left: 0, top: 0, width, height }) as DOMRect;
    callback([{ contentRect: { width, height } } as ResizeObserverEntry], {} as ResizeObserver);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", SizedBoxes);
});

afterEach(() => {
  boxes.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const frame = () => vi.advanceTimersByTime(20);

function picture(): HTMLElement {
  return screen.getByTestId("diagram-canvas").firstElementChild as HTMLElement;
}

test("the picture is fitted in its box, then zoomed and fitted again by the buttons", () => {
  mountView(
    () => (
      <ZoomableViewport
        contentSize={{ width: 400, height: 200 }}
        testID="diagram"
        accessibilityLabel="다이어그램"
      >
        <svg data-testid="drawing" />
      </ZoomableViewport>
    ),
    {},
  );
  layOut(200, 200);
  expect(screen.getByRole("img", { name: "다이어그램" })).toBeTruthy();
  expect(screen.getByTestId("drawing")).toBeTruthy();
  expect(picture().style.width).toBe("200px");
  expect(picture().style.height).toBe("100px");

  const [zoomIn, zoomOut, fit] = screen.getAllByRole("button") as HTMLButtonElement[];
  expect(fit?.disabled).toBe(true);
  zoomIn?.click();
  frame();
  expect(picture().style.transform).toContain("scale(1.25)");
  expect(fit?.disabled).toBe(false);
  zoomOut?.click();
  frame();
  expect(picture().style.transform).toContain("scale(1)");
  zoomIn?.click();
  frame();
  fit?.click();
  frame();
  expect(picture().style.transform).toBe("translate3d(0px, 0px, 0) scale(1)");
});

test("zooming stops at its limits", () => {
  mountView(
    () => (
      <ZoomableViewport contentSize={{ width: 100, height: 100 }} minScale={1} maxScale={1.25}>
        <div />
      </ZoomableViewport>
    ),
    {},
  );
  layOut(100, 100);
  const [zoomIn, zoomOut] = screen.getAllByRole("button") as HTMLButtonElement[];
  expect(zoomOut?.disabled).toBe(true);
  zoomIn?.click();
  frame();
  expect(zoomIn?.disabled).toBe(true);
  expect(zoomOut?.disabled).toBe(false);
});

test("the wheel zooms with ⌘ or Ctrl held, or always when asked", () => {
  const { container } = mountView(
    () => (
      <ZoomableViewport contentSize={{ width: 100, height: 100 }} testID="diagram">
        <div />
      </ZoomableViewport>
    ),
    {},
  );
  layOut(100, 100);
  const canvas = screen.getByTestId("diagram-canvas");
  const plain = new WheelEvent("wheel", { deltaY: -100, cancelable: true });
  canvas.dispatchEvent(plain);
  frame();
  expect(plain.defaultPrevented).toBe(false);
  expect(picture().style.transform).toContain("scale(1)");
  const held = new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, cancelable: true });
  canvas.dispatchEvent(held);
  frame();
  expect(held.defaultPrevented).toBe(true);
  expect(picture().style.transform).toContain("scale(1.25)");
  // Without a name the picture is not announced.
  expect(container.querySelector("[role='img']")).toBeNull();
});

test("the caller's actions follow the zoom buttons, and a click beside the picture is theirs", () => {
  const close = vi.fn();
  mountView(
    () => (
      <ZoomableViewport
        contentSize={{ width: 100, height: 50 }}
        testID="diagram"
        onPressOutsideContent={close}
        actions={[{ icon: X, label: "닫기", onPress: close, testID: "diagram-close" }]}
      >
        <div />
      </ZoomableViewport>
    ),
    {},
  );
  layOut(100, 100);
  const buttons = screen.getAllByRole("button");
  expect(buttons).toHaveLength(4);
  expect(buttons[3]?.getAttribute("aria-label")).toBe("닫기");
  const canvas = screen.getByTestId("diagram-canvas");
  // The picture fills the middle 50px; a click on it is not outside.
  canvas.dispatchEvent(new MouseEvent("click", { clientX: 50, clientY: 50, bubbles: true }));
  expect(close).not.toHaveBeenCalled();
  canvas.dispatchEvent(new MouseEvent("click", { clientX: 50, clientY: 5, bubbles: true }));
  expect(close).toHaveBeenCalledTimes(1);
  screen.getByTestId("diagram-close").click();
  expect(close).toHaveBeenCalledTimes(2);
});

test("the buttons show for good once the picture was touched", () => {
  mountView(
    () => (
      <ZoomableViewport contentSize={{ width: 100, height: 100 }} testID="diagram">
        <div />
      </ZoomableViewport>
    ),
    {},
  );
  const slot = () => screen.getAllByRole("button")[0]?.parentElement as HTMLElement;
  expect(slot().classList.contains("pointer-events-auto")).toBe(false);
  const canvas = screen.getByTestId("diagram-canvas");
  canvas.setPointerCapture = () => {};
  const touch = new MouseEvent("pointerdown", { bubbles: true });
  Object.assign(touch, { pointerType: "touch", pointerId: 1 });
  canvas.dispatchEvent(touch);
  expect(slot().classList.contains("pointer-events-auto")).toBe(true);
});

test("an image stays clear until it has painted, and says when it fails", () => {
  const onError = vi.fn();
  mountView(
    () => (
      <ZoomableImage
        uri="https://example.test/a.png"
        contentSize={{ width: 10, height: 10 }}
        onError={onError}
      />
    ),
    {},
  );
  const image = screen.getByTestId("zoomable-image-image") as HTMLImageElement;
  const viewport = screen.getByTestId("zoomable-image");
  expect(image.getAttribute("src")).toBe("https://example.test/a.png");
  expect(image.getAttribute("draggable")).toBe("false");
  expect(viewport.classList.contains("opacity-0")).toBe(true);
  image.dispatchEvent(new Event("load"));
  expect(viewport.classList.contains("opacity-0")).toBe(false);
  image.dispatchEvent(new Event("error"));
  expect(onError).toHaveBeenCalledTimes(1);
});
