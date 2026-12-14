// @vitest-environment jsdom
import { mount } from "@stoa/view";
import { afterEach, expect, test, vi } from "vitest";
import { SessionPicker, type SessionPickerRequest, type StoredSession } from "./session-picker";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  document.body.innerHTML = "";
});

const session = (fields: Partial<StoredSession>): StoredSession => ({
  threadId: "thread",
  name: null,
  preview: "",
  cwd: "/work",
  updatedAt: Date.UTC(2026, 0, 1),
  openPaneId: null,
  ...fields,
});

const sessions = [
  session({ threadId: "a", name: "Auth refactor", preview: "refactor the auth module" }),
  session({ threadId: "b", preview: "write the release notes" }),
  session({ threadId: "c" }),
];

async function render(request: SessionPickerRequest, resume: unknown = { reused: false }) {
  const call = vi.fn(async (method: string, _args: unknown[]) =>
    method === "listSessions" ? sessions : resume,
  );
  const container = document.createElement("div");
  document.body.append(container);
  unmount = mount(
    <SessionPicker provider="claude" cwd="/work" request={request} call={call} />,
    container,
  );
  await tick();
  return call;
}

function row(label: string) {
  const found = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`Missing row: ${label}`);
  return found;
}

test("lists the directory's sessions by name, first request or neither, and resumes the one pressed", async () => {
  const call = await render({ all: false });
  expect(call).toHaveBeenCalledWith("listSessions", [{ all: false }]);
  expect([...document.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
    expect.stringContaining("Auth refactor"),
    expect.stringContaining("write the release notes"),
    expect.stringContaining("제목 없는 세션"),
  ]);
  row("write the release notes 이어 하기").click();
  await tick();
  expect(call).toHaveBeenLastCalledWith("resumeSession", [{ sessionId: "b" }]);
  expect(document.querySelector("[role=alert]")).toBeNull();
});

test("starts with the command's search and every directory, and stays when another Pane has the session", async () => {
  const call = await render({ all: true, query: "auth" }, { reused: true });
  expect(call).toHaveBeenCalledWith("listSessions", [{ all: true }]);
  expect(document.querySelectorAll("li")).toHaveLength(1);
  row("Auth refactor 이어 하기").click();
  await tick();
  expect(document.querySelector("[role=alert]")?.textContent).toBe(
    "이 세션은 다른 패널에서 열려 있습니다.",
  );
});

test("lists every directory's sessions on request and keeps the rows pressed once one opens", async () => {
  const call = await render({ all: false });
  [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent === "모든 디렉터리")
    ?.click();
  await tick();
  expect(call).toHaveBeenLastCalledWith("listSessions", [{ all: true }]);
  row("Auth refactor 이어 하기").click();
  await tick();
  // The Pane becomes the session's; until it does, no second choice starts.
  expect(row("write the release notes 이어 하기").disabled).toBe(true);
});
