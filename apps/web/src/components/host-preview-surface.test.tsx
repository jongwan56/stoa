// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { afterEach, expect, it, vi } from "vitest";
import { HostPreviewSurface } from "./host-preview-surface";

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.replaceChildren();
});

function render(address: string, embedded: boolean) {
  const container = document.createElement("div");
  document.body.append(container);
  const previewApi = {
    previewAddress: vi.fn(),
    savePreviewAddress: vi.fn(),
    openHostPreview: vi.fn(() => new Promise<never>(() => {})),
    closeHostPreview: vi.fn(),
  };
  unmount = mount(
    <HostPreviewSurface
      address={address}
      daemonId={() => "daemon"}
      hostName={() => "Host"}
      online={() => true}
      embedded={() => embedded}
      previewApi={previewApi as never}
    />,
    container,
  );
  return container;
}

const lock = (container: HTMLElement) =>
  container.querySelector('[role="img"][aria-label="암호화 안 됨"]');

it("marks a Host preview in the address bar with the open lock alone", () => {
  const container = render("http://localhost:3000/", true);
  const mark = lock(container);
  expect(mark?.textContent).toBe("");
  expect(mark?.querySelector(".lucide-lock-open")).not.toBeNull();
});

it("leaves a public site unmarked", () => {
  const container = render("https://example.com/", true);
  expect(lock(container)).toBeNull();
  expect(container.textContent).not.toContain("암호화");
});

it("tells why a Host preview opened in a new tab is readable by the server", () => {
  const container = render("http://localhost:3000/", false);
  expect(container.textContent).toContain("Stoa 서버가 미리보기 요청과 응답을 읽을 수 있습니다.");
  expect(container.textContent).not.toContain("암호화 안 됨");
});
