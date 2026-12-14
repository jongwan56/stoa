// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { afterEach, expect, test, vi } from "vitest";
import { unsavedChanges } from "./unsaved-changes";

const frames = () => new Promise((resolve) => setTimeout(resolve, 40));
let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  document.body.innerHTML = "";
});

function button(label: string) {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
    (candidate) => candidate.textContent === label,
  );
  if (!found) throw new Error(`no ${label} button`);
  return found;
}

test("discarding unsaved changes runs the leave that asked, keeping them runs nothing", async () => {
  const leave = vi.fn();
  let guard: ReturnType<typeof unsavedChanges> | undefined;
  unmount = mount(
    (() => {
      guard = unsavedChanges(() => true);
      return guard.confirmation;
    })(),
    document.body,
  );
  guard?.requestLeave(leave);
  await frames();
  button("계속 편집").click();
  await frames();
  expect(leave).not.toHaveBeenCalled();
  guard?.requestLeave(leave);
  await frames();
  button("변경 내용 버리기").click();
  await frames();
  expect(leave).toHaveBeenCalledOnce();
});
