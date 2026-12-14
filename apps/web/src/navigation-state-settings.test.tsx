// @vitest-environment jsdom
// Settings routes, saving, unregistering and theme.

import { expect, test, vi } from "vitest";
import { api } from "./api";
import {
  CLIENT_ID_KEY,
  DEVICE_SETTINGS_KEY,
  reloadPage,
  SIDEBAR_WIDTH_KEY,
} from "./browser-storage";
import { MUTATION_OUTBOX_KEY, rememberMutation } from "./mutation-outbox";
import { NAVIGATION_STORAGE_KEY } from "./navigation-persistence";
import { act } from "./test-support/act";
import {
  click,
  clickAnywhere,
  container,
  installAppHarness,
  remountApp,
  required,
  until,
  view,
} from "./test-support/app-harness";

// vi.mock calls are hoisted above the imports, so they take the shared factories from vi.hoisted.
const fixture = await vi.hoisted(() => import("./test-support/app-fixture"));
vi.mock("./browser-storage", fixture.mockBrowserStorage);
vi.mock("./versions", fixture.mockVersions);
vi.mock("./generated/protocol-validators", fixture.mockProtocolValidators);
vi.mock("./api", fixture.mockApi);
vi.mock("./agent-direct", fixture.mockAgentDirect);

installAppHarness();

test("settings uses a separate route and preserves the workspace surface", async () => {
  const activeSurface = view();
  await act(async () =>
    required(container.querySelector<HTMLButtonElement>('[aria-label="설정"]')).click(),
  );

  expect(window.location.pathname).toBe("/settings");
  expect(container.querySelector(".settings-page")).not.toBeNull();
  expect(document.querySelector(".settings-dialog")).toBeNull();
  expect(activeSurface.isConnected).toBe(true);
  expect(activeSurface.closest<HTMLElement>(".workspace-page")?.getAttribute("aria-hidden")).toBe(
    "true",
  );
  expect(container.querySelector(".workspace-sidebar")?.hasAttribute("inert")).toBe(true);
  expect(container.querySelector(".workspace-sidebar")?.getAttribute("aria-hidden")).toBe("true");
  expect(container.querySelector<HTMLElement>(".settings-page")?.className).toContain("inset-0");
  expect(container.querySelector<HTMLHRElement>(".sidebar-resize-handle")?.tabIndex).toBe(-1);

  await act(async () => {
    window.history.replaceState(null, "", "/");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(container.querySelector(".settings-page")).toBeNull();
  expect(view()).toBe(activeSurface);
  expect(container.querySelector(".workspace-sidebar")?.hasAttribute("inert")).toBe(false);
});

test("settings lists Hosts and opens shortcuts from About", async () => {
  await act(async () =>
    required(container.querySelector<HTMLButtonElement>('[aria-label="설정"]')).click(),
  );
  expect(window.location.pathname).toBe("/settings");
  await click(".settings-page main button", "Host 추가");
  const install = required(document.querySelector('[role="dialog"]'));
  expect(install.textContent).toContain("Host 설치 안내");
  expect(install.querySelector('[role="combobox"]')).not.toBeNull();
  expect(install.textContent).not.toContain("Server 목록");
  await clickAnywhere('[data-slot="dialog-close"]');

  await clickAnywhere('.settings-page main [aria-label="Host 관리"]');
  expect(window.location.pathname).toBe("/settings/hosts/d1");
  expect(container.querySelector(".settings-page main")?.textContent).toContain("Stoa 버전");

  await clickAnywhere('[aria-label="설정으로 돌아가기"]');
  await until(() => window.location.pathname === "/settings");

  await click(".settings-page main button", "정보");
  expect(window.location.pathname).toBe("/settings/about");
  await click(".settings-page main button", "단축키");
  expect(window.location.pathname).toBe("/settings/shortcuts");
  expect(
    container.querySelector('[aria-labelledby="settings-shortcuts-agent-pane"]'),
  ).not.toBeNull();
  await clickAnywhere('[aria-label="정보로 돌아가기"]');
  await until(() => window.location.pathname === "/settings/about");
});

test("closing Settings exits directly to the workspace from a nested route", async () => {
  await act(async () =>
    required(container.querySelector<HTMLButtonElement>('[aria-label="설정"]')).click(),
  );
  await clickAnywhere('.settings-page main [aria-label="Host 관리"]');
  expect(window.location.pathname).toBe("/settings/hosts/d1");

  // Closing traverses the browser's history. The click completes before popstate is delivered.
  const traversed = new Promise<void>((resolve) => {
    window.addEventListener("popstate", () => resolve(), { once: true });
  });
  await act(async () =>
    required(container.querySelector<HTMLButtonElement>('[aria-label="설정 닫기"]')).click(),
  );
  await traversed;
  expect(window.location.pathname).toBe("/");
  expect(container.querySelector(".settings-page")).toBeNull();
  expect(container.querySelector(".workspace-page")?.getAttribute("aria-hidden")).toBe("false");
});

test("going up rewinds the detail visit and closing Settings clears the whole Back path", async () => {
  window.history.replaceState(null, "", "/before");
  window.history.pushState(null, "", "/");
  await clickAnywhere('[aria-label="설정"]');
  await click(".settings-page main button", "정보");
  await click(".settings-page main button", "단축키");
  await clickAnywhere('[aria-label="정보로 돌아가기"]');
  await until(() => window.location.pathname === "/settings/about");
  window.history.back();
  await until(() => window.location.pathname === "/settings");
  await clickAnywhere('.settings-page main [aria-label="Host 관리"]');
  await clickAnywhere('[aria-label="설정 닫기"]');
  await until(() => window.location.pathname === "/");
  window.history.back();
  await until(() => window.location.pathname === "/before");
});

test("logout delivers the outbox, then clears the person's browser state and reloads", async () => {
  window.localStorage.setItem(SIDEBAR_WIDTH_KEY, "300");
  window.localStorage.setItem(CLIENT_ID_KEY, "00000000-0000-7000-8000-00000000c11e");
  window.localStorage.setItem("stoa-drafts", "draft text");
  window.sessionStorage.setItem("anything", "person data");
  const unsent = {
    clientId: "00000000-0000-7000-8000-00000000c11e",
    mutationId: "00000000-0000-7000-8000-0000000000aa",
    command: { type: "tabRename" as const, tabId: "t2", name: "Renamed offline" },
  };
  rememberMutation(unsent);
  // The original composer saves its draft when it unmounts, so the clear must come after that.
  const composer = required(view().querySelector("textarea"));
  await act(async () => {
    required(Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set).call(
      composer,
      "Unsent draft",
    );
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    required(container.querySelector<HTMLButtonElement>('[aria-label="설정"]')).click(),
  );
  await click(".settings-page main button", "나와 이 기기");
  await click(".settings-page main button", "등록 해제");
  const confirm = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
      (button) => button.textContent?.includes("등록 해제"),
    );
  await until(() => Boolean(confirm()));
  await act(async () => required(confirm()).click());
  await until(() => vi.mocked(reloadPage).mock.calls.length === 1);

  const delivered = vi
    .mocked(api.mutate)
    .mock.calls.findIndex(([request]) => request.mutationId === unsent.mutationId);
  expect(delivered).toBeGreaterThanOrEqual(0);
  expect(vi.mocked(api.mutate).mock.invocationCallOrder[delivered]).toBeLessThan(
    required(vi.mocked(api.logout).mock.invocationCallOrder[0]),
  );
  expect(window.localStorage.getItem(MUTATION_OUTBOX_KEY)).toBeNull();
  expect(window.localStorage.getItem("stoa-drafts")).toBeNull();
  expect(window.localStorage.getItem(NAVIGATION_STORAGE_KEY)).toBeNull();
  const kept = Array.from({ length: window.localStorage.length }, (_, index) =>
    window.localStorage.key(index),
  );
  expect(kept.sort()).toEqual([CLIENT_ID_KEY, SIDEBAR_WIDTH_KEY].sort());
  expect(window.sessionStorage.length).toBe(0);
  expect(container.textContent).toContain("Stoa 시작하기");
});

async function typeFont(page: HTMLElement, value: string) {
  const input = required(page.querySelector<HTMLInputElement>('[name="terminalFontFamily"]'));
  await act(async () => {
    required(Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set).call(
      input,
      value,
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  return input;
}

test("a failed settings save keeps Settings open and restores the saved value", async () => {
  const setItem = Storage.prototype.setItem;
  const failing = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    if (key === DEVICE_SETTINGS_KEY) throw new Error("full");
    setItem.call(this, key, value);
  });
  await act(async () =>
    required(container.querySelector<HTMLButtonElement>('[aria-label="설정"]')).click(),
  );
  await click(".settings-page main button", "화면과 입력");
  const page = required(container.querySelector<HTMLElement>(".settings-page"));
  const saved = required(page.querySelector<HTMLInputElement>('[name="terminalFontFamily"]')).value;
  const input = await typeFont(page, "Broken Font");
  await until(() => page.querySelector('[role="alert"]') !== null);
  failing.mockRestore();
  expect(page.isConnected).toBe(true);
  expect(page.querySelector('[role="alert"]')?.textContent).toBe(
    "이 브라우저에 설정을 저장할 수 없습니다.",
  );
  expect(input.value).toBe(saved);
});

test("settings apply on this device as they change and stay on the page", async () => {
  await act(async () =>
    required(container.querySelector<HTMLButtonElement>('[aria-label="설정"]')).click(),
  );
  await click(".settings-page main button", "화면과 입력");
  const page = required(container.querySelector<HTMLElement>(".settings-page"));
  // A device that saved nothing shows the appearance every device starts from.
  expect(required(page.querySelector<HTMLInputElement>('[name="terminalFontFamily"]')).value).toBe(
    "Sarasa Term K Nerd Font",
  );
  await typeFont(page, "JetBrains Mono");
  await until(() => page.textContent?.includes("설정을 저장했습니다.") ?? false);

  expect(window.location.pathname).toBe("/settings/display");
  expect(JSON.parse(window.localStorage.getItem(DEVICE_SETTINGS_KEY) ?? "{}")).toMatchObject({
    terminalFontFamily: "JetBrains Mono",
    terminalTheme: "app",
  });
  expect(api.mutate).not.toHaveBeenCalled();
});

test("terminal theme can override the application theme", async () => {
  window.localStorage.setItem(
    DEVICE_SETTINGS_KEY,
    JSON.stringify({ theme: "dark", terminalTheme: "light" }),
  );
  await remountApp();
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(document.documentElement.dataset.terminalTheme).toBe("light");
});
