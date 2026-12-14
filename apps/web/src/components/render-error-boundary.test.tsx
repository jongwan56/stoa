// @vitest-environment jsdom
import { effect, mount, signal } from "@stoa/view";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { reloadPage } from "../browser-storage";
import { NAVIGATION_STORAGE_KEY } from "../navigation-persistence";
import { recordTelemetry } from "../telemetry";
import { AppRenderError, RenderErrorBoundary } from "./render-error-boundary";

vi.mock("../browser-storage", async (original) => ({
  ...(await original<typeof import("../browser-storage")>()),
  reloadPage: vi.fn(),
}));
vi.mock("../telemetry", async (original) => ({
  ...(await original<typeof import("../telemetry")>()),
  recordTelemetry: vi.fn(),
}));

let unmount: (() => void) | undefined;
let container: HTMLDivElement;
beforeEach(() => {
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(() => {
  unmount?.();
  unmount = undefined;
  container.remove();
  vi.restoreAllMocks();
  vi.mocked(recordTelemetry).mockClear();
});

function Failing(props: { name: () => string }) {
  if (props.name() === "broken") throw new Error("Rendering failed\nwith details");
  return <p>{props.name()}</p>;
}

test("content that replaces a failed surface renders without a retry", () => {
  const name = signal("broken");
  unmount = mount(
    <RenderErrorBoundary
      scope="pane"
      surface="terminal"
      resetKey={name}
      fallback={(error) => <p role="alert">{error.message}</p>}
    >
      <Failing name={name} />
    </RenderErrorBoundary>,
    container,
  );
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Rendering failed");
  // Recorded without the message.
  expect(recordTelemetry).toHaveBeenCalledWith("client.error", {
    tags: expect.objectContaining({ type: "render", scope: "pane", surface: "terminal" }),
  });
  expect(JSON.stringify(vi.mocked(recordTelemetry).mock.calls)).not.toContain("Rendering failed");
  name.set("replacement");
  expect(container.textContent).toBe("replacement");
});

test("an effect that fails later takes its surface down, and a retry draws it again", () => {
  const broken = signal(false);
  let attempts = 0;
  function Watcher() {
    attempts += 1;
    effect(() => {
      if (broken()) throw new Error("Effect failed");
    });
    return <p>working</p>;
  }
  unmount = mount(
    <div>
      <span>outside</span>
      <RenderErrorBoundary
        scope="pane"
        fallback={(error, retry) => (
          <button type="button" onClick={retry}>
            {error.message}
          </button>
        )}
      >
        <Watcher />
      </RenderErrorBoundary>
    </div>,
    container,
  );
  expect(container.textContent).toBe("outsideworking");
  broken.set(true);
  expect(container.textContent).toBe("outsideEffect failed");
  broken.set(false);
  container.querySelector("button")?.click();
  expect(container.textContent).toBe("outsideworking");
  expect(attempts).toBe(2);
});

test("the app fallback reloads, or reopens without the Tab it was restoring", () => {
  localStorage.setItem(NAVIGATION_STORAGE_KEY, '{"version":1}');
  unmount = mount(<AppRenderError error={new Error("Rendering failed\nmore")} />, container);
  expect(container.textContent).toContain("Stoa를 표시하지 못했습니다");
  // Only the first line of the message, for the person reporting it.
  expect(container.textContent).toContain("Rendering failed");
  expect(container.textContent).not.toContain("more");
  const press = (label: string) =>
    [...container.querySelectorAll("button")].find((button) => button.textContent === label);

  press("다시 불러오기")?.click();
  expect(reloadPage).toHaveBeenCalledTimes(1);
  expect(localStorage.getItem(NAVIGATION_STORAGE_KEY)).not.toBeNull();

  press("기본 화면으로 열기")?.click();
  expect(reloadPage).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem(NAVIGATION_STORAGE_KEY)).toBeNull();
});
