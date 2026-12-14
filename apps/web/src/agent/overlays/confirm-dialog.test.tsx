// @vitest-environment jsdom
import { confirmDialog } from "@stoa/agent-core/utils/confirm-dialog";
import { expect, test } from "vitest";
import { mountView, settle } from "../test-kit";
import { ConfirmDialogHost } from "./confirm-dialog";

const question = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const button = (name: string) =>
  [...(question()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
    (element) => element.textContent === name,
  );

/** Asks `input` through the Pane and waits for the question to be drawn. */
async function ask(input: Parameters<typeof confirmDialog>[0]) {
  const answer = confirmDialog(input);
  await settle();
  return answer;
}

test("a question shows its title and message over its labelled actions, and confirming answers yes", async () => {
  mountView(ConfirmDialogHost, null);
  const answer = ask({
    title: "파일을 삭제할까요?",
    message: "“sample.md”을 삭제하면 디스크에서 영구 제거됩니다.",
    confirmLabel: "삭제",
    cancelLabel: "취소",
    destructive: true,
  });
  await settle();
  expect(question()?.textContent).toContain("파일을 삭제할까요?");
  expect(question()?.textContent).toContain("“sample.md”을 삭제하면 디스크에서 영구 제거됩니다.");
  expect(button("취소")).toBeDefined();
  // What cannot be undone is filled with danger.
  expect(button("삭제")?.dataset.variant).toBe("destructive");
  button("삭제")?.click();
  expect(await answer).toBe(true);
});

test("cancel and Escape answer no, and a question that undoes nothing confirms plainly", async () => {
  mountView(ConfirmDialogHost, null);
  const reload = ask({ title: "다시 불러올까요?", message: "편집 내용이 사라집니다." });
  await settle();
  expect(button("확인")?.dataset.variant).toBe("default");
  button("취소")?.click();
  expect(await reload).toBe(false);
  const detach = ask({ title: "분리할까요?", message: "따로 계속합니다." });
  await settle();
  question()?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
  expect(await detach).toBe(false);
});

test("a newer question answers no to the one shown", async () => {
  mountView(ConfirmDialogHost, null);
  const first = ask({ title: "First?", message: "One" });
  const second = ask({ title: "Second?", message: "Two" });
  expect(await first).toBe(false);
  await settle();
  expect(question()?.textContent).toContain("Second?");
  button("확인")?.click();
  expect(await second).toBe(true);
});

test("a Pane leaving the screen answers no and stops asking, and with no Pane nothing can ask", async () => {
  const host = mountView(ConfirmDialogHost, null);
  const answer = ask({ title: "Reload?", message: "Your edits are lost." });
  host.active.set(false);
  expect(await answer).toBe(false);
  await expect(confirmDialog({ title: "Reload?", message: "Again" })).rejects.toThrow(
    "No web confirmation backend",
  );
  host.active.set(true);
  const again = ask({ title: "Reload?", message: "Again" });
  host.unmount();
  expect(await again).toBe(false);
});

test("after an answer focus goes back to what last held it before the question", async () => {
  mountView(ConfirmDialogHost, null);
  const row = document.createElement("div");
  row.tabIndex = 0;
  document.body.append(row);
  row.focus();
  const answer = ask({ title: "파일을 삭제할까요?", message: "sample.md" });
  await settle();
  expect(document.activeElement).not.toBe(row);
  button("취소")?.click();
  expect(await answer).toBe(false);
  await new Promise((done) => requestAnimationFrame(done));
  expect(document.activeElement).toBe(row);
});
