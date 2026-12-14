// @vitest-environment jsdom
import { APP_SETTINGS_KEY } from "@stoa/agent-core/pane-settings";
import { expect, test, vi } from "vitest";
import { mountView, settle } from "../test-kit";
import { ConversationSettingsPage } from "./settings-page";

vi.mock("@stoa/agent-core/hardware-keyboard", () => ({
  hardwareKeyboardPresent: () => true,
}));

async function frames() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  await settle();
}

const control = (name: string) =>
  document.querySelector<HTMLElement>(`[aria-label="${name}"]`) ??
  [...document.querySelectorAll<HTMLElement>("[aria-label]")].find((element) =>
    element.getAttribute("aria-label")?.startsWith(`${name}: `),
  );
const saved = () => JSON.parse(localStorage.getItem(APP_SETTINGS_KEY) ?? "{}");

test("shows the stored settings once read, and saves each change", async () => {
  localStorage.setItem(
    APP_SETTINGS_KEY,
    JSON.stringify({ sendShortcut: "mod-enter", chatDisplay: "collapseTurns" }),
  );
  mountView(() => <ConversationSettingsPage />, {});
  expect(document.querySelector("section")).toBeNull();
  await vi.waitFor(() => expect(document.querySelectorAll("section")).toHaveLength(3));
  expect([...document.querySelectorAll("section h3")].map((title) => title.textContent)).toEqual([
    "에이전트 대화",
    "보내기",
    "편집기",
  ]);
  expect(control("전송 단축키")?.getAttribute("aria-label")).toMatch(
    /^전송 단축키: (⌘|Ctrl)\+Enter$/,
  );

  const reasoning = control("추론 자동 펼치기");
  expect(reasoning?.getAttribute("aria-checked")).toBe("false");
  reasoning?.click();
  await vi.waitFor(() => expect(saved().autoExpandReasoning).toBe(true));
  // The switch stays the one the user flipped.
  expect(control("추론 자동 펼치기")).toBe(reasoning);
  expect(reasoning?.getAttribute("aria-checked")).toBe("true");

  const display = control("채팅 표시");
  expect(display?.getAttribute("aria-label")).toBe("채팅 표시: 턴 접기");
  display?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  display?.click();
  await frames();
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.map((item) => [item.textContent, item.getAttribute("aria-checked")])).toEqual([
    ["전체", "false"],
    ["도구 호출 접기", "false"],
    ["턴 접기", "true"],
  ]);
  items[0]?.click();
  await vi.waitFor(() => expect(saved().chatDisplay).toBe("full"));
  expect(display?.getAttribute("aria-label")).toBe("채팅 표시: 전체");
});
