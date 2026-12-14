// @vitest-environment jsdom
// Back and forward history, native Back, and navigation restored after reload or a deep link.

import { expect, test, vi } from "vitest";
import { api } from "./api";
import * as enrollment from "./e2e/enrollment";
import { clearPendingDeepLink, peekPendingDeepLink, publishDeepLink } from "./native-bridge";
import { NAVIGATION_STORAGE_KEY } from "./navigation-persistence";
import { act } from "./test-support/act";
import { apiFixture } from "./test-support/app-fixture";
import {
  click,
  clickAnywhere,
  container,
  focusPane,
  installAppHarness,
  ready,
  remountApp,
  replacePrimaryPaneLayout,
  required,
  resizeCompact,
  selectedMobilePane,
  settle,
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

function historyButton(label: "뒤로가기" | "앞으로가기") {
  return required(
    container.querySelector<HTMLButtonElement>(`.sidebar-brand [aria-label="${label}"]`),
  );
}

test("history traverses exact Workspace/Tab visits after old surfaces are evicted", async () => {
  const first = view();
  expect(historyButton("뒤로가기").disabled).toBe(true);
  expect(historyButton("앞으로가기").disabled).toBe(true);
  await click(".tab-list button", "Tab 2");
  await click(".workspace-list button", "Workspace B");
  await click(".workspace-list button", "Workspace A");
  expect(view().id).toBe("tab-panel-t2");
  for (const tabId of ["t3", "t2", "t1"]) {
    await clickAnywhere('.sidebar-brand [aria-label="뒤로가기"]');
    expect(view().id).toBe(`tab-panel-${tabId}`);
  }
  expect(view()).not.toBe(first);
  expect(first.isConnected).toBe(false);
  expect(historyButton("뒤로가기").disabled).toBe(true);
  await clickAnywhere('.sidebar-brand [aria-label="앞으로가기"]');
  expect(view().id).toBe("tab-panel-t2");
  await click(".tab-list button", "Tab 1");
  expect(historyButton("앞으로가기").disabled).toBe(true);
  await clickAnywhere('.sidebar-brand [aria-label="뒤로가기"]');
  expect(view().id).toBe("tab-panel-t2");
  expect(api.mutate).not.toHaveBeenCalled();
});

test("desktop closes return to the recent Pane in the Tab without adding a history stop", async () => {
  await replacePrimaryPaneLayout(["p1", "p4", "p5"]);
  await focusPane("p5");
  await focusPane("p1");
  await replacePrimaryPaneLayout(["p4", "p5"], 3);
  expect(view().querySelector(".focused")?.getAttribute("data-pane-id")).toBe("p5");
  expect(historyButton("뒤로가기").disabled).toBe(true);
});

test("history ignores Pane focus and restores the Tab's current Pane selection", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  await focusPane("p4");
  expect(historyButton("뒤로가기").disabled).toBe(true);
  await click(".tab-list button", "Tab 2");
  await clickAnywhere('.sidebar-brand [aria-label="뒤로가기"]');
  await focusPane("p1");
  expect(historyButton("뒤로가기").disabled).toBe(true);
  expect(historyButton("앞으로가기").disabled).toBe(false);
  await clickAnywhere('.sidebar-brand [aria-label="앞으로가기"]');
  await clickAnywhere('.sidebar-brand [aria-label="뒤로가기"]');
  await resizeCompact(true);
  expect(selectedMobilePane()).toBe("p1");
});

test("reload restores the active workspace and each workspace and tab selection", async () => {
  await replacePrimaryPaneLayout(["p1", "p4"]);
  await focusPane("p4");
  await click(".tab-list button", "Tab 2");
  await ready("p2");
  await click(".workspace-list button", "Workspace B");
  await ready("p3");

  expect(JSON.parse(window.localStorage.getItem(NAVIGATION_STORAGE_KEY) ?? "null")).toMatchObject({
    version: 1,
    activeWorkspaceId: "w2",
    lastTabByWorkspace: { w1: "t2", w2: "t3" },
    paneSelection: { t1: { paneId: "p4", order: ["p1", "p4"] } },
  });

  apiFixture.primaryPaneIds = ["p1", "p4"];
  await remountApp();
  await until(() => view().getAttribute("aria-labelledby") === "tab-t3");
  expect(container.querySelector(".workspace-list [aria-current=page]")?.textContent).toContain(
    "Workspace B",
  );
  expect(document.activeElement?.tagName).not.toBe("TEXTAREA");

  await click(".workspace-list button", "Workspace A");
  expect(container.querySelector(".tab-list [aria-current=page]")?.textContent).toContain("Tab 2");
  await click(".tab-list button", "Tab 1");
  await resizeCompact(true);
  expect(selectedMobilePane()).toBe("p4");
});

test("reload reconciles stale stored targets and a deep link still takes priority", async () => {
  window.sessionStorage.setItem(
    NAVIGATION_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      activeWorkspaceId: "deleted-workspace",
      lastTabByWorkspace: { w1: "deleted-tab", deleted: "deleted-tab" },
      paneSelection: {
        t1: { paneId: "deleted-pane", order: ["deleted-pane"] },
        deleted: { paneId: "deleted-pane", order: ["deleted-pane"] },
      },
    }),
  );

  await remountApp();
  await until(() => view().getAttribute("aria-labelledby") === "tab-t1");
  expect(container.querySelector(".workspace-list [aria-current=page]")?.textContent).toContain(
    "Workspace A",
  );
  expect(JSON.parse(window.localStorage.getItem(NAVIGATION_STORAGE_KEY) ?? "null")).toMatchObject({
    activeWorkspaceId: "w1",
    lastTabByWorkspace: { w1: "t1" },
    paneSelection: { t1: { paneId: "p1" } },
  });

  await act(async () =>
    window.dispatchEvent(
      new CustomEvent("stoa-native-deep-link", {
        detail: { url: `${window.location.origin}/open?paneId=p3` },
      }),
    ),
  );
  await settle();
  expect(view().getAttribute("aria-labelledby")).toBe("tab-t3");
  expect(container.querySelector(".workspace-list [aria-current=page]")?.textContent).toContain(
    "Workspace B",
  );
});

test("a notification tap refreshes a stale projection before selecting its Pane", async () => {
  await resizeCompact(true);
  const bootstrapBefore = vi.mocked(api.bootstrap).mock.calls.length;
  // The app was suspended while another client created this Pane.
  apiFixture.primaryPaneIds = ["p1", "p4"];
  await act(async () => {
    publishDeepLink(`${window.location.origin}/open?paneId=p4`, "pushAction");
  });
  await until(() => selectedMobilePane() === "p4");
  expect(vi.mocked(api.bootstrap).mock.calls.length).toBeGreaterThan(bootstrapBefore);
  expect(peekPendingDeepLink()).toBeNull();
});

test("a reload keeps the Pane chosen since launch instead of opening the launch link again", async () => {
  await resizeCompact(true);
  apiFixture.primaryPaneIds = ["p1", "p4"];
  const launch = `${window.location.origin}/open?paneId=p4&notificationId=n1`;
  await remountApp(() => publishDeepLink(launch, "launchUrl"));
  await until(() => selectedMobilePane() === "p4");
  await focusPane("p1");
  expect(selectedMobilePane()).toBe("p1");

  await remountApp();
  // The Android shell answers the reloaded page with the same launch link.
  await act(async () => {
    publishDeepLink(launch, "launchUrl");
  });
  await settle();
  expect(peekPendingDeepLink()).toBeNull();
  expect(selectedMobilePane()).toBe("p1");
  // A tap on that notification while the app runs still opens its Pane.
  await act(async () => {
    publishDeepLink(launch, "appUrlOpen");
  });
  await until(() => selectedMobilePane() === "p4");
});

test("a notification that starts the app is not reopened by a reload either", async () => {
  await resizeCompact(true);
  apiFixture.primaryPaneIds = ["p1", "p4"];
  const launch = `${window.location.origin}/open?paneId=p4&notificationId=n1`;
  // The shell reports the tap twice, as the launch URL and as the push action, before any projection.
  await remountApp(() => {
    publishDeepLink(launch, "launchUrl");
    publishDeepLink(`${window.location.origin}/open?paneId=p4`, "pushAction");
  });
  await until(() => selectedMobilePane() === "p4");
  await focusPane("p1");

  await remountApp(() => publishDeepLink(launch, "launchUrl"));
  await settle();
  expect(peekPendingDeepLink()).toBeNull();
  expect(selectedMobilePane()).toBe("p1");
});

test("a launch link still opens its Pane when the page is replaced before routing", async () => {
  await resizeCompact(true);
  apiFixture.primaryPaneIds = ["p1", "p4"];
  const launch = `${window.location.origin}/open?paneId=p4&notificationId=n1`;
  await remountApp(() => {
    publishDeepLink(launch, "launchUrl");
    publishDeepLink(`${window.location.origin}/open?paneId=p4`, "pushAction");
    // Registration navigates to a new page, which loses the push action held in memory.
    clearPendingDeepLink(required(peekPendingDeepLink()));
    publishDeepLink(launch, "launchUrl");
  });
  await until(() => selectedMobilePane() === "p4");
});

test("a direct /open?paneId= visit routes to the Pane and cleans the URL to /", async () => {
  window.history.replaceState(null, "", "/open?paneId=p3");
  await remountApp();
  await until(() => view().getAttribute("aria-labelledby") === "tab-t3");
  expect(container.querySelector(".workspace-list [aria-current=page]")?.textContent).toContain(
    "Workspace B",
  );
  expect(window.location.pathname).toBe("/");
  expect(window.location.search).toBe("");
});

test("a /open?paneId= visit for a missing Pane cleans the URL and shows a notice", async () => {
  window.history.replaceState(null, "", "/open?paneId=missing-pane");
  await remountApp();
  await until(() => window.location.pathname === "/");
  expect(window.location.search).toBe("");
  await until(() =>
    Boolean(
      document
        .querySelector('[data-slot="app-toast"]')
        ?.textContent?.includes("패널을 찾을 수 없습니다"),
    ),
  );
});

test("a /open?paneId= visit waits for Host keys to settle before declaring the Pane missing", async () => {
  let finishKeys!: (status: enrollment.HostKeyStatus) => void;
  const keyCheck = new Promise<enrollment.HostKeyStatus>((resolve) => {
    finishKeys = resolve;
  });
  vi.spyOn(enrollment, "syncHostKeys").mockImplementationOnce(() => keyCheck);

  window.history.replaceState(null, "", "/open?paneId=p3");
  await remountApp();
  await settle();
  // While Host keys are still initializing, the link stays queued without a false missing notice.
  expect(window.location.pathname).toBe("/open");
  expect(document.querySelector('[data-slot="app-toast"]')).toBeNull();
  expect(peekPendingDeepLink()?.url).toContain("/open?paneId=p3");

  finishKeys("ready");
  await until(() =>
    Boolean(container.querySelector('[role="tabpanel"][aria-labelledby="tab-t3"]')),
  );
  expect(view().getAttribute("aria-labelledby")).toBe("tab-t3");
  expect(container.querySelector(".workspace-list [aria-current=page]")?.textContent).toContain(
    "Workspace B",
  );
  expect(window.location.pathname).toBe("/");
  expect(document.querySelector('[data-slot="app-toast"]')).toBeNull();
});

test("an earlier slow deep-link refresh does not override a newer link that already opened", async () => {
  let finishSlowReload!: () => void;
  const originalBootstrap = vi.mocked(api.bootstrap).getMockImplementation();
  const slowReload = new Promise<void>((resolve) => {
    finishSlowReload = resolve;
  });
  vi.mocked(api.bootstrap).mockImplementationOnce(async () => {
    await slowReload;
    return originalBootstrap ? originalBootstrap() : Promise.reject(new Error("no mock"));
  });

  await act(async () => {
    publishDeepLink(`${window.location.origin}/open?paneId=p4`, "appUrlOpen");
  });
  // Before p4's refresh completes, p3 arrives and resolves immediately.
  await act(async () => {
    publishDeepLink(`${window.location.origin}/open?paneId=p3`, "appUrlOpen");
  });
  await until(() => view().getAttribute("aria-labelledby") === "tab-t3");
  expect(peekPendingDeepLink()).toBeNull();

  // Now p4's slow refresh resolves with p4 present; p3 must still win.
  apiFixture.primaryPaneIds = ["p1", "p4"];
  finishSlowReload();
  await settle();
  expect(view().getAttribute("aria-labelledby")).toBe("tab-t3");
  expect(document.querySelector('[data-slot="app-toast"]')).toBeNull();
});

test("a newer missing deep link triggers a fresh bootstrap instead of reusing an earlier in-flight one", async () => {
  let finishFirst!: () => void;
  const originalBootstrap = vi.mocked(api.bootstrap).getMockImplementation();
  const firstReload = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  vi.mocked(api.bootstrap).mockImplementationOnce(async () => {
    if (!originalBootstrap) throw new Error("no mock");
    // Capture the stale snapshot before p4 exists, then hold it in flight.
    const stale = await originalBootstrap();
    await firstReload;
    return stale;
  });

  await resizeCompact(true);
  await act(async () => {
    publishDeepLink(`${window.location.origin}/open?paneId=missing-a`, "appUrlOpen");
  });
  // While missing-a's bootstrap is still in flight, p4 is created and linked.
  apiFixture.primaryPaneIds = ["p1", "p4"];
  await act(async () => {
    publishDeepLink(`${window.location.origin}/open?paneId=p4`, "appUrlOpen");
  });
  finishFirst();
  // Because deepLinkRouting calls reload(true), p4 starts a fresh read after the stale one and opens.
  await until(() => selectedMobilePane() === "p4");
  expect(document.querySelector('[data-slot="app-toast"]')).toBeNull();
});

test("a newer link still opens when an earlier in-flight refresh already delivered its Pane and the follow-up refresh fails", async () => {
  let finishFirst!: () => void;
  const originalBootstrap = vi.mocked(api.bootstrap).getMockImplementation();
  const firstReload = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  vi.mocked(api.bootstrap)
    .mockImplementationOnce(async () => {
      await firstReload;
      if (!originalBootstrap) throw new Error("no mock");
      return originalBootstrap();
    })
    .mockRejectedValueOnce(new Error("transient network failure"));

  await resizeCompact(true);
  await act(async () => {
    publishDeepLink(`${window.location.origin}/open?paneId=missing-a`, "appUrlOpen");
  });
  apiFixture.primaryPaneIds = ["p1", "p4"];
  await act(async () => {
    publishDeepLink(`${window.location.origin}/open?paneId=p4`, "appUrlOpen");
  });
  finishFirst();
  await until(() => selectedMobilePane() === "p4");
  expect(peekPendingDeepLink()).toBeNull();
});

test("a persistently unreadable workspace does not block missing-Pane resolution indefinitely", async () => {
  const originalBootstrap = vi.mocked(api.bootstrap).getMockImplementation();
  vi.mocked(api.bootstrap).mockImplementation(async () => {
    if (!originalBootstrap) throw new Error("no mock");
    const snapshot = await originalBootstrap();
    return {
      ...snapshot,
      // Simulate an encrypted workspace on d1 that remains undecryptable even after reopening.
      unopenedHosts: ["d1"],
    };
  });

  window.history.replaceState(null, "", "/open?paneId=missing-pane");
  await remountApp();
  await until(() => window.location.pathname === "/");
  await until(() =>
    Boolean(
      document
        .querySelector('[data-slot="app-toast"]')
        ?.textContent?.includes("패널을 찾을 수 없습니다"),
    ),
  );
});

test("signing out after opening a /open?paneId= link does not reopen OpenPaneInAppScreen", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0 Safari/537.36",
  );
  const assign = vi.fn();
  window.history.replaceState(null, "", "/open?paneId=p3");
  await remountApp();
  await until(() => view().getAttribute("aria-labelledby") === "tab-t3");
  expect(window.location.pathname).toBe("/");

  vi.spyOn(window, "location", "get").mockReturnValue({
    ...window.location,
    href: window.location.href,
    origin: window.location.origin,
    pathname: window.location.pathname,
    search: window.location.search,
    hash: window.location.hash,
    assign,
    reload: vi.fn(),
  } as Location);

  await clickAnywhere('[aria-label="설정"]');
  await click(".settings-page main button", "나와 이 기기");
  await click(".settings-page main button", "등록 해제");
  await clickAnywhere('[role="alertdialog"][data-open] button:last-of-type');
  await until(() => Boolean(container.querySelector("#register-title")));
  expect(container.querySelector("#open-pane-title")).toBeNull();
  expect(assign).not.toHaveBeenCalled();
});

test("native Back closes the workspace menu and drawer before traversing Tab visits", async () => {
  const first = view();
  await click(".tab-list button", "Tab 2");
  await resizeCompact(true);
  await clickAnywhere(".mobile-brand-trigger");
  await clickAnywhere('[aria-label="Workspace A 메뉴"]');
  async function nativeBack() {
    const event = new CustomEvent("stoa-native-back", { cancelable: true });
    await act(async () => {
      window.dispatchEvent(event);
    });
    await settle();
    return event.defaultPrevented;
  }
  expect(await nativeBack()).toBe(true);
  expect(document.querySelector('[data-slot="dropdown-menu-content"][data-open]')).toBeNull();
  expect(document.querySelector('[data-slot="drawer-content"][data-open]')).not.toBeNull();
  expect(view().id).toBe("tab-panel-t2");
  await nativeBack();
  expect(document.querySelector('[data-slot="drawer-content"][data-open]')).toBeNull();
  expect(view().id).toBe("tab-panel-t2");
  await nativeBack();
  expect(view()).toBe(first);
  expect(await nativeBack()).toBe(false);
  expect(api.mutate).not.toHaveBeenCalled();
});

test("native Back from a directly loaded settings path uses parents and never old WebView history", async () => {
  const browserBack = vi.spyOn(window.history, "back");
  await act(async () => {
    window.history.replaceState(
      { stoaSettings: true, session: "a-previous-launch" },
      "",
      "/settings/hosts/d1",
    );
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  for (const path of ["/settings", "/"]) {
    await act(async () => {
      window.dispatchEvent(new CustomEvent("stoa-native-back", { cancelable: true }));
    });
    expect(window.location.pathname).toBe(path);
  }
  expect(browserBack).not.toHaveBeenCalled();
  browserBack.mockRestore();
});

test.each(["macos", "windows"])("%s mouse buttons take one layer or visit", async (platform) => {
  document.documentElement.dataset.nativePlatform = platform;
  async function mouse(button: number) {
    await act(async () => {
      const events =
        platform === "windows"
          ? ["pointerdown", "mousedown", "pointerup", "mouseup", "auxclick"]
          : ["mousedown", "mouseup"];
      for (const type of events) {
        const event = new MouseEvent(type, { button, bubbles: true, cancelable: true });
        expect(document.body.dispatchEvent(event)).toBe(false);
      }
    });
    await settle();
  }
  // Settings moves through browser history, which jsdom traverses a task or two later.
  const path = (expected: string) => until(() => window.location.pathname === expected);
  try {
    await mouse(3);
    expect(view().id).toBe("tab-panel-t1");
    await click(".tab-list button", "Tab 2");
    await mouse(3);
    expect(view().id).toBe("tab-panel-t1");
    await mouse(4);
    expect(view().id).toBe("tab-panel-t2");
    await clickAnywhere('[aria-label="설정"]');
    await click(".settings-page main button", "화면과 입력");
    const font = required(container.querySelector<HTMLInputElement>('[name="terminalFontFamily"]'));
    font.focus();
    font.value = "Mouse Back Font";
    font.dispatchEvent(new Event("input", { bubbles: true }));
    await mouse(3);
    await path("/settings");
    await mouse(4);
    await path("/settings/display");
    expect(container.querySelector<HTMLInputElement>('[name="terminalFontFamily"]')?.value).toBe(
      "Mouse Back Font",
    );
    await mouse(3);
    await path("/settings");
    await click(".settings-page main button", "정보");
    await mouse(3);
    await path("/settings");
    await mouse(4);
    await path("/settings/about");
    await mouse(3);
    await path("/settings");
    await click(".settings-page main button", "나와 이 기기");
    await click(".settings-page main button", "등록 해제");
    await mouse(4);
    expect(document.querySelector('[role="alertdialog"][data-open]')).not.toBeNull();
    await mouse(3);
    expect(document.querySelector('[role="alertdialog"][data-open]')).toBeNull();
    await path("/settings/device");
    await mouse(3);
    await path("/settings");
    await mouse(3);
    await path("/");
    await mouse(3);
    expect(view().id).toBe("tab-panel-t1");
    await mouse(4);
    expect(view().id).toBe("tab-panel-t2");
    await mouse(4);
    await path("/");
  } finally {
    delete document.documentElement.dataset.nativePlatform;
  }
});

test("desktop mouse navigation leaves side buttons to the browser outside the Desktop apps", async () => {
  await click(".tab-list button", "Tab 2");
  for (const platform of [undefined, "android"]) {
    if (platform) document.documentElement.dataset.nativePlatform = platform;
    try {
      await act(async () => {
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "auxclick"]) {
          const event = new MouseEvent(type, { button: 3, bubbles: true, cancelable: true });
          expect(document.body.dispatchEvent(event)).toBe(true);
        }
      });
      expect(view().id).toBe("tab-panel-t2");
    } finally {
      delete document.documentElement.dataset.nativePlatform;
    }
  }
});
