// @vitest-environment jsdom

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, type InstallSessionSummary } from "../api";
import { base64url } from "../e2e/bytes";
import { approveHostFromLink } from "../e2e/enrollment";
import {
  agentPane,
  button,
  buttonContaining,
  click,
  find,
  fixtureId,
  fixtureSnapshot,
  fixtureTab,
  fixtureWorkspace,
  HOST_ID,
  mountApp,
  P1,
  type StubServer,
  stubBrowser,
  stubServer,
  T1,
  until,
  W1,
} from "./test-harness";

vi.mock("../e2e/enrollment", async (original) => ({
  ...(await original<typeof import("../e2e/enrollment")>()),
  approveHostFromLink: vi.fn(),
}));

// Lightweight surface stand-in: jsdom does not host the Agent stream.
vi.mock("../components/agent-surface", () => ({
  AgentSurface: () => document.createElement("div"),
}));

/** Requests the tests open are still waiting: a request leaves the list at its expiry. */
const open = new Date(Date.now() + 3_600_000).toISOString();
const macMini: InstallSessionSummary = {
  userCode: "ABCD-1234",
  hostname: "mac-mini",
  platform: "macos",
  architecture: "aarch64",
  daemonVersion: "0.2.128",
  expiresAt: open,
  existingDaemonId: HOST_ID,
};
const reconnect: InstallSessionSummary = {
  userCode: "WXYZ-0002",
  hostname: "build-box",
  platform: "linux",
  architecture: "x86_64",
  daemonVersion: "0.2.127",
  expiresAt: open,
  existingDaemonId: HOST_ID,
};
const newHost: InstallSessionSummary = {
  userCode: "NEWH-0003",
  hostname: "team-mac",
  platform: "macos",
  architecture: "aarch64",
  daemonVersion: "0.2.330",
  expiresAt: open,
  existingDaemonId: null,
};

const linkSecret = new Uint8Array(32).fill(7);

let server: StubServer;
let unmount = async () => {};
beforeEach(() => {
  vi.clearAllMocks();
  stubBrowser();
  window.history.replaceState(null, "", "/");
  const tab = fixtureTab(T1, W1, [agentPane(P1)], "Tab 1");
  server = stubServer({
    snapshot: fixtureSnapshot([fixtureWorkspace(W1, "Workspace", [tab])], [tab]),
  });
});
afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function mountWith(installs: InstallSessionSummary[]) {
  server.pendingInstalls = installs;
  ({ unmount } = await mountApp());
  await until(() => banner() !== undefined);
}
const banner = () =>
  [...document.querySelectorAll("button")].find((item) =>
    item.textContent?.includes("Host 승인 요청"),
  );
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
function details() {
  return Object.fromEntries(
    [...find('[role="dialog"]').querySelectorAll("dl > div")].map((row) => [
      row.querySelector("dt")?.textContent,
      row.querySelector("dd")?.textContent,
    ]),
  );
}

test("the banner counts waiting relinks and approval reloads the list", async () => {
  await mountWith([macMini]);
  expect(banner()?.textContent).toContain("1개의 Host가 승인을 기다립니다.");
  expect(dialog()).toBeNull();
  expect(api.pendingInstalls).toHaveBeenCalledTimes(1);

  await click(buttonContaining("Host 승인 요청"));
  expect(dialog()?.textContent).toContain("Host 다시 연결 승인");
  expect(dialog()?.textContent).toContain("mac-mini · macos aarch64");
  expect(details()).toEqual({ "확인 코드": "ABCD-1234", 버전: "0.2.128" });

  expect(dialog()?.querySelector("input")).toBeNull();
  server.pendingInstalls = [];
  await click(button("승인"));
  expect(api.approveInstall).toHaveBeenCalledWith("ABCD-1234");
  expect(api.denyInstall).not.toHaveBeenCalled();
  await until(() => dialog() === null);
  await until(() => banner() === undefined);
  expect(api.pendingInstalls).toHaveBeenCalledTimes(2);
});

test("denying a new Host's request closes the dialog and reloads the list", async () => {
  await mountWith([newHost]);
  await click(buttonContaining("Host 승인 요청"));
  expect(dialog()?.textContent).toContain("team-mac 컴퓨터가 추가를 기다립니다");
  expect(dialog()?.textContent).toContain("macos · aarch64");
  expect(details()).toEqual({
    "확인 코드": "NEWH-0003",
    버전: "0.2.330",
  });
  server.pendingInstalls = [];
  await click(button("거절"));
  expect(api.denyInstall).toHaveBeenCalledWith("NEWH-0003");
  expect(api.approveInstall).not.toHaveBeenCalled();
  await until(() => dialog() === null);
  await until(() => banner() === undefined);
  expect(api.pendingInstalls).toHaveBeenCalledTimes(2);
});

test("an approval link opens its own request without a click and approval leaves the link", async () => {
  window.history.replaceState(null, "", `/install/approve/${reconnect.userCode}`);
  await mountWith([macMini, reconnect]);
  expect(banner()?.textContent).toContain("2개의 Host가 승인을 기다립니다.");
  await until(() => dialog() !== null);
  expect(details()["확인 코드"]).toBe("WXYZ-0002");
  expect(dialog()?.textContent).toContain("build-box · linux x86_64");

  await click(button("승인"));
  expect(api.approveInstall).toHaveBeenCalledWith("WXYZ-0002");
  await until(() => dialog() === null);
  expect(window.location.pathname).toBe("/");
});

test("an approval link for an unknown code leaves other relinks closed", async () => {
  window.history.replaceState(null, "", "/install/approve/GONE-0000");
  await mountWith([macMini, reconnect]);
  expect(dialog()).toBeNull();
  await click(buttonContaining("Host 승인 요청"));
  expect(details()["확인 코드"]).toBe("ABCD-1234");
});

test("a new Host waiting for its link only points to that link from the banner", async () => {
  await mountWith([newHost]);
  await click(buttonContaining("Host 승인 요청"));
  expect(dialog()?.textContent).toContain("team-mac 컴퓨터가 추가를 기다립니다");
  expect(dialog()?.textContent).toContain("team-mac 컴퓨터에 표시된 링크를 이 기기에서 열거나");
  expect(
    [...find('[role="dialog"]').querySelectorAll("button")].map((item) => item.textContent),
  ).not.toContain("승인");
  expect(dialog()?.textContent).not.toContain("Host 추가");
});

test("an approval link pairs this device with the new Host and leaves the address", async () => {
  vi.mocked(approveHostFromLink).mockResolvedValue(undefined);
  window.history.replaceState(
    null,
    "",
    `/install/approve/${newHost.userCode}#${base64url(linkSecret)}`,
  );
  await mountWith([newHost]);
  await until(() => dialog() !== null);
  expect(dialog()?.textContent).toContain("team-mac 컴퓨터를 Host로 추가할까요?");
  expect(dialog()?.textContent).toContain("macos · aarch64");
  expect(dialog()?.textContent).toContain(
    "이 기기와, 이 기기와 연결된 다른 기기에서 사용하게 됩니다.",
  );
  expect(details()["확인 코드"]).toBe("NEWH-0003");

  server.pendingInstalls = [];
  await click(button("Host 추가"));
  expect(approveHostFromLink).toHaveBeenCalledWith(fixtureId(2), "NEWH-0003", linkSecret);
  expect(api.approveInstall).not.toHaveBeenCalled();
  await until(() => dialog() === null);
  expect(window.location.pathname).toBe("/");
  expect(window.location.hash).toBe("");
});

test("a failed approval from a link stays open and says why", async () => {
  vi.mocked(approveHostFromLink).mockRejectedValue(new Error("이 링크는 만료되었습니다."));
  window.history.replaceState(
    null,
    "",
    `/install/approve/${newHost.userCode}#${base64url(linkSecret)}`,
  );
  await mountWith([newHost]);
  await until(() => dialog() !== null);
  await click(button("Host 추가"));
  await until(() => dialog()?.textContent?.includes("이 링크는 만료되었습니다.") === true);
  expect(window.location.hash).not.toBe("");
});
