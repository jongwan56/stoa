// @vitest-environment jsdom

import { mount } from "@stoa/view";
import { getByRole, queryByRole } from "@testing-library/dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App";
import { ApiError, api } from "./api";
import { keyInvitationAttempted, loadDeviceSession, redeemKeyInvitation } from "./e2e/enrollment";
import {
  nativeEnvironment,
  openNativeServerList,
  takeNativeInvitationConfirmation,
} from "./native-bridge";
import { act } from "./test-support/act";
import {
  appInvitationLink,
  browserSupportsStoaApp,
  DeviceRegistrationScreen,
  defaultDeviceName,
  pairingCodeFromPath,
} from "./workspace-shell/app-screens";
import {
  appOpenPaneLink,
  clearPendingDeepLink,
  peekPendingDeepLink,
  publishDeepLink,
} from "./workspace-shell/deep-links";

/** This Server's distribution, whose apps alone receive its links. */
const handoff = { appLinkOrigin: "https://app-links.example", urlScheme: "acme-stoa" };

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  api: {
    authStatus: vi.fn(async () => ({ authenticated: false })),
    appHandoff: vi.fn(async () => handoff),
    bootstrap: vi.fn(async () => {
      throw new ApiError("로그인이 필요합니다.", 401, { code: "unauthorized" });
    }),
    previewInvite: vi.fn(async () => ({ kind: "daemon" })),
  },
}));

vi.mock("./e2e/enrollment", async (original) => ({
  ...(await original<typeof import("./e2e/enrollment")>()),
  resumeKeyInvitation: vi.fn(async () => {}),
  loadDeviceSession: vi.fn(async () => ({ status: { authenticated: false }, keyLost: false })),
  redeemKeyInvitation: vi.fn(),
  keyInvitationAttempted: vi.fn(async () => false),
}));

const redeem = vi.mocked(redeemKeyInvitation);
const fragment = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const pairingPath = `/pair/ABCDE-FGHJK#${fragment}`;
const joinedDevice = { deviceId: "d", daemonIds: ["h"] };

vi.mock("./native-bridge", async (original) => ({
  ...(await original<typeof import("./native-bridge")>()),
  nativeEnvironment: vi.fn(async () => null),
  openNativeServerList: vi.fn(async () => undefined),
  takeNativeInvitationConfirmation: vi.fn(async () => false),
}));

let root: (() => void) | undefined;
let container: HTMLDivElement | undefined;
const replace = vi.fn();
const assign = vi.fn();

async function render(path = "/") {
  window.history.replaceState(null, "", path);
  // The page reloads itself after registering; keep the test page where it is.
  vi.spyOn(window, "location", "get").mockReturnValue({
    ...window.location,
    href: window.location.href,
    origin: window.location.origin,
    pathname: window.location.pathname,
    search: window.location.search,
    hash: window.location.hash,
    replace,
    assign,
  } as Location);
  const element = document.createElement("div");
  document.body.append(element);
  container = element;
  await act(async () => {
    root = mount(<App />, element);
  });
}

function page() {
  if (!container) throw new Error("Nothing is rendered");
  return container;
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(async () => {
  const rendered = root;
  if (rendered) await act(async () => rendered());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  redeem.mockReset();
  vi.mocked(openNativeServerList).mockClear();
  replace.mockReset();
  assign.mockReset();
  const pending = peekPendingDeepLink();
  if (pending) clearPendingDeepLink(pending);
});

const input = (name: string) => page().querySelector<HTMLInputElement>(`input[name="${name}"]`);
async function submit() {
  await act(async () =>
    page()
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}

test("invitation links and browsers fill the registration form", () => {
  expect(pairingCodeFromPath("/pair/ABCDE-FGHJK")).toBe("ABCDE-FGHJK");
  expect(pairingCodeFromPath("/workspaces")).toBeNull();
  const mac =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";
  expect(defaultDeviceName(mac, false)).toBe("Chrome · macOS");
  // Brave sends Chrome's user agent and says who it is only through navigator.brave.
  expect(defaultDeviceName(mac, true)).toBe("Brave · macOS");
});

test("an unregistered browser asks for the invitation, then registers as if the link were opened", async () => {
  redeem.mockResolvedValueOnce({ result: joinedDevice, pending: false });
  await render();
  expect(getByRole(page(), "heading", { name: "Stoa 시작하기" })).toBeTruthy();
  // Host setup waits behind its own disclosure; the device questions wait for the invitation.
  expect(queryByRole(page(), "combobox", { name: "플랫폼" })).toBeNull();
  expect(input("deviceName")).toBeNull();
  expect(queryByRole(page(), "switch", { name: "이 브라우저 기억하기" })).toBeNull();
  await act(() => getByRole(page(), "button", { name: "아직 Host가 없나요?" }).click());
  expect(getByRole(page(), "combobox", { name: "플랫폼" })).toBeTruthy();
  expect(queryByRole(page(), "button", { name: "Server 목록" })).toBeNull();
  expect(page().querySelector('input[type="password"]')).toBeNull();
  const code = input("code");
  if (!code) throw new Error("The invitation code field is missing");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(code, window.location.origin + pairingPath);
    code.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const history = vi.spyOn(window.history, "replaceState");
  await act(() => getByRole(page(), "button", { name: "다음" }).click());
  expect(redeem).not.toHaveBeenCalled();
  expect(history).toHaveBeenLastCalledWith(null, "", pairingPath);
  expect(getByRole(page(), "heading", { name: "이 기기 등록" })).toBeTruthy();
  expect(input("code")).toBeNull();
  expect(queryByRole(page(), "button", { name: "아직 Host가 없나요?" })).toBeNull();
  expect(page().textContent).toContain("이 기기 이름");
  const remember = getByRole(page(), "switch", { name: "이 브라우저 기억하기" });
  expect(remember.getAttribute("aria-checked")).toBe("true");
  await act(() => remember.click());
  await submit();
  expect(redeem).toHaveBeenCalledWith(
    null,
    "ABCDE-FGHJK",
    new Uint8Array(32),
    expect.any(String),
    false,
    undefined,
  );
  expect(replace).toHaveBeenCalledWith("/");
});

test("a pasted invitation requires the whole link and the current Server origin", async () => {
  redeem.mockResolvedValueOnce({ result: joinedDevice, pending: false });
  await render();
  const field = input("code");
  if (!field) throw new Error("The invitation code field is missing");
  const enter = async (value: string) => {
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit();
  };
  await enter("not-a-code#private");
  await enter(`https://evil.example${pairingPath}`);
  await enter("ABCDE-FGHJK");
  expect(redeem).not.toHaveBeenCalled();
  expect(page().querySelector('[role="alert"]')?.textContent).toContain(
    "초대 링크 전체가 필요합니다",
  );
  await enter(window.location.origin + pairingPath);
  expect(redeem).not.toHaveBeenCalled();
  await submit();
  expect(redeem).toHaveBeenCalledExactlyOnceWith(
    null,
    "ABCDE-FGHJK",
    new Uint8Array(32),
    expect.any(String),
    true,
    undefined,
  );
});

test("an unregistered app can open its Server list without an invitation", async () => {
  vi.mocked(nativeEnvironment).mockResolvedValueOnce({
    protocolMajor: 2,
    protocolMinor: 0,
    shellVersion: "0.2.60",
    platform: "macos",
    appOrigin: window.location.origin,
    capabilities: ["serversV1", "inviteFragmentV1"],
  });
  await render();
  expect(input("code")?.value).toBe("");
  const serverList = getByRole<HTMLButtonElement>(page(), "button", { name: "Server 목록" });
  expect(serverList.disabled).toBe(false);
  await act(async () => serverList.click());
  expect(openNativeServerList).toHaveBeenCalledOnce();
  expect(redeem).not.toHaveBeenCalled();
});

test("Android, macOS and Windows browsers on an invitation offer only their own distribution's app", async () => {
  const android =
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36";
  const mac =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0 Safari/537.36";
  const windows =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/140.0 Safari/537.36";
  const iphone =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
  for (const ua of [android, mac, windows]) {
    expect(browserSupportsStoaApp(ua)).toBe(true);
  }
  expect(browserSupportsStoaApp(iphone)).toBe(false);
  const invitation = `https://stoa.example.com${pairingPath}`;
  const link = encodeURIComponent(invitation);
  // Android: a verified App Link of the distribution's origin, the secret in its fragment, never a
  // custom scheme another app could claim.
  expect(appInvitationLink(invitation, handoff, android)).toBe(
    `https://app-links.example/invite#${link}`,
  );
  // The App Link origin's own invitation already is an App Link.
  expect(appInvitationLink(`https://app-links.example${pairingPath}`, handoff, android)).toBeNull();
  // The Desktop: the distribution's own URL scheme.
  for (const ua of [mac, windows]) {
    expect(appInvitationLink(invitation, handoff, ua)).toBe(`acme-stoa://invite?link=${link}`);
  }
  expect(appInvitationLink(invitation, handoff, iphone)).toBeNull();

  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(mac);
  await render(pairingPath);
  const open = [...page().querySelectorAll("button")].find(
    (button) => button.textContent === "Stoa 앱에서 열기",
  );
  expect(open?.getAttribute("type")).toBe("button");
  await act(async () => open?.click());
  expect(assign).toHaveBeenCalledWith(
    `acme-stoa://invite?link=${encodeURIComponent(window.location.href)}`,
  );
});

test("an invitation the Android app did not take stays out of the page and its address", async () => {
  vi.mocked(loadDeviceSession).mockClear();
  vi.mocked(api.appHandoff).mockClear();
  const invitation = `https://stoa.example.com${pairingPath}`;
  await render(`/invite#${encodeURIComponent(invitation)}`);
  expect(getByRole(page(), "heading", { name: "Stoa 앱이 열리지 않았습니다" })).toBeTruthy();
  expect(document.URL).toBe(`${window.location.origin}/invite`);
  expect(page().textContent).not.toContain("stoa.example.com");
  expect(loadDeviceSession).not.toHaveBeenCalled();
  expect(api.appHandoff).not.toHaveBeenCalled();
  expect(redeem).not.toHaveBeenCalled();
});

test("a new Host's approval link in an unregistered browser says to open it where Stoa is used", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0 Safari/537.36",
  );
  await render(`/install/approve/ABCD-EFGH#${fragment}`);
  expect(
    getByRole(page(), "heading", { name: "이 브라우저는 Stoa에 연결되어 있지 않습니다" }),
  ).toBeTruthy();
  expect(page().textContent).toContain("같은 코드(ABCD-EFGH)가 보이는지 확인하세요.");
  // It never offers to register this browser or take an invitation instead.
  expect(page().querySelector("form")).toBeNull();
  expect(queryByRole(page(), "heading", { name: "Stoa 시작하기" })).toBeNull();
  // An installed Stoa app here may be a device that uses Stoa.
  const open = [...page().querySelectorAll("button")].find(
    (button) => button.textContent === "Stoa 앱에서 열기",
  );
  await act(async () => open?.click());
  expect(assign).toHaveBeenCalledWith(
    `acme-stoa://invite?link=${encodeURIComponent(window.location.href)}`,
  );
});

test("an expired invitation shows the Server's reason", async () => {
  redeem.mockRejectedValueOnce(new ApiError("초대 코드가 맞지 않거나 만료되었습니다.", 409));
  await render(pairingPath);
  expect(getByRole(page(), "heading", { name: "이 기기 등록" })).toBeTruthy();
  expect(queryByRole(page(), "combobox", { name: "플랫폼" })).toBeNull();
  expect(input("code")).toBeNull();
  await submit();
  expect(page().querySelector('[role="alert"]')?.textContent).toContain("만료");
  expect(replace).not.toHaveBeenCalled();
});

test("too many wrong codes ask for the Server's wait", async () => {
  redeem.mockRejectedValueOnce(
    new ApiError("Too many attempts", 429, {
      code: "too_many_login_attempts",
      retryAfterSeconds: 125,
    }),
  );
  await render(pairingPath);
  await submit();
  expect(page().querySelector('[role="alert"]')?.textContent).toBe(
    "등록 시도가 너무 많습니다. 2분 5초 뒤 다시 시도해 주세요.",
  );
});

test("a Host invitation for a new person asks their name and keeps the same code", async () => {
  redeem
    .mockRejectedValueOnce(
      new ApiError("처음 오셨네요. 이름을 알려 주세요.", 409, { code: "person_name_required" }),
    )
    .mockResolvedValueOnce({ result: { ...joinedDevice, personName: "지훈" }, pending: false });
  await render(pairingPath);
  expect(input("personName")).toBeNull();
  // Browsers on platforms without a Stoa app do not offer the installed app.
  expect(page().textContent).not.toContain("Stoa 앱에서 열기");
  await submit();
  expect(page().textContent).toContain("처음 오셨네요");
  expect(page().querySelector('[role="alert"]')).toBeNull();
  expect(replace).not.toHaveBeenCalled();
  const person = input("personName");
  if (!person) throw new Error("The name field is missing");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(person, "지훈");
    person.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await submit();
  expect(redeem).toHaveBeenLastCalledWith(
    null,
    "ABCDE-FGHJK",
    new Uint8Array(32),
    expect.any(String),
    true,
    "지훈",
  );
  expect(replace).toHaveBeenCalledWith("/");
});

const appEnvironment = {
  protocolMajor: 2,
  protocolMinor: 0,
  shellVersion: "1.0.0",
  platform: "windows" as const,
  appOrigin: window.location.origin,
  capabilities: ["serversV1" as const, "inviteFragmentV1" as const, "invitationConfirmV1" as const],
};

test("a Host invitation in a browser says another device of yours should add this one instead", async () => {
  // Nothing is confirmed until the Server has said what the invitation does.
  let answer!: (value: { kind: "daemon" }) => void;
  vi.mocked(api.previewInvite).mockReturnValueOnce(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  await render(pairingPath);
  expect(getByRole<HTMLButtonElement>(page(), "button", { name: "연결" }).disabled).toBe(true);
  await act(async () => answer({ kind: "daemon" }));
  await vi.waitFor(() =>
    expect(page().textContent).toContain("별도의 사람으로 등록되어 내 다른 Host를 받지 못합니다"),
  );
  expect(page().textContent).toContain("Server: ");
  const cancel = getByRole(page(), "button", { name: "취소" });
  expect(getByRole(page(), "button", { name: "연결" })).toBeTruthy();
  expect(getByRole<HTMLButtonElement>(page(), "button", { name: "연결" }).disabled).toBe(false);
  await act(async () => cancel.click());
  expect(replace).toHaveBeenCalledWith("/");
  expect(redeem).not.toHaveBeenCalled();
});

test("a redemption that may have committed is finished, never cancelled", async () => {
  // The answer was lost: the redemption, holding the new device's key, is kept to retry.
  redeem.mockRejectedValueOnce(new Error("네트워크 오류"));
  vi.mocked(keyInvitationAttempted).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await render(pairingPath);
  await vi.waitFor(() =>
    expect(getByRole<HTMLButtonElement>(page(), "button", { name: "연결" }).disabled).toBe(false),
  );
  await submit();
  await vi.waitFor(() => expect(page().textContent).toContain("네트워크 오류"));
  expect(queryByRole(page(), "button", { name: "취소" })).toBeNull();
  expect(getByRole(page(), "button", { name: "연결" })).toBeTruthy();
});

test("an invitation the Server cannot describe is not offered", async () => {
  vi.mocked(api.previewInvite).mockRejectedValueOnce(
    new ApiError("초대가 만료되었습니다.", 409, { code: "conflict" }),
  );
  await render(pairingPath);
  await vi.waitFor(() => expect(page().textContent).toContain("초대가 만료되었습니다."));
  expect(getByRole<HTMLButtonElement>(page(), "button", { name: "연결" }).disabled).toBe(true);
});

test("an Add a device link in the app asks once, naming whose devices, with only Connect and Cancel", async () => {
  vi.mocked(api.previewInvite).mockResolvedValue({ kind: "device", personName: "지훈" });
  vi.mocked(nativeEnvironment).mockResolvedValue(appEnvironment);
  await render(pairingPath);
  await vi.waitFor(() =>
    expect(getByRole(page(), "heading", { name: "이 기기를 지훈의 기기로 추가" })).toBeTruthy(),
  );
  expect(page().textContent).not.toContain("별도의 사람");
  expect([...page().querySelectorAll("button")].map((button) => button.textContent)).toEqual([
    "연결",
    "취소",
  ]);
  expect(input("deviceName")).toBeNull();
  await act(async () => getByRole(page(), "button", { name: "취소" }).click());
  expect(openNativeServerList).toHaveBeenCalledOnce();
  expect(redeem).not.toHaveBeenCalled();
  vi.mocked(api.previewInvite).mockResolvedValue({ kind: "daemon" });
  vi.mocked(nativeEnvironment).mockResolvedValue(null);
});

test("an invitation the app already confirmed on its own screen completes without another press", async () => {
  redeem.mockResolvedValueOnce({ result: joinedDevice, pending: false });
  vi.mocked(nativeEnvironment).mockResolvedValue(appEnvironment);
  vi.mocked(takeNativeInvitationConfirmation).mockResolvedValueOnce(true);
  try {
    await render(pairingPath);
    await vi.waitFor(() => expect(redeem).toHaveBeenCalledOnce());
    expect(redeem.mock.calls[0]?.[4]).toBe(true);
  } finally {
    vi.mocked(nativeEnvironment).mockResolvedValue(null);
  }
});

test("a registered device that opens a device link joins that person and says so", async () => {
  redeem.mockResolvedValueOnce({
    result: { deviceId: "d", daemonIds: ["h", "i"], joined: true, personName: "지훈" },
    pending: false,
  });
  window.history.replaceState(null, "", "/pair/ABCDE-FGHJK");
  vi.spyOn(window, "location", "get").mockReturnValue({
    ...window.location,
    pathname: "/pair/ABCDE-FGHJK",
    replace,
  } as Location);
  const element = document.createElement("div");
  document.body.append(element);
  container = element;
  await act(async () => {
    root = mount(
      <DeviceRegistrationScreen registered inviteSecret={new Uint8Array(32)} />,
      element,
    );
  });
  await submit();
  expect(page().textContent).toContain("내 기기로 합쳤습니다");
  expect(page().textContent).toContain("지훈의 기기입니다");
  expect(replace).not.toHaveBeenCalled();
  await act(async () => getByRole(page(), "button", { name: "계속" }).click());
  expect(replace).toHaveBeenCalledWith("/");
});

test("a fragmentless invitation cannot redeem", async () => {
  await render("/pair/ABCDE-FGHJK");
  expect(getByRole(page(), "heading", { name: "Stoa 시작하기" })).toBeTruthy();
  await submit();
  expect(redeem).not.toHaveBeenCalled();
  expect(page().textContent).toContain("초대 링크 전체가 필요합니다");
});

test("an offline Host leaves registration waiting after device enrollment", async () => {
  const history = vi.spyOn(window.history, "replaceState");
  redeem.mockResolvedValueOnce({ result: joinedDevice, pending: true });
  await render(pairingPath);
  // An unused invitation keeps its whole link, so a reload or another browser can still use it.
  expect(history).not.toHaveBeenCalledWith(null, "", "/pair/ABCDE-FGHJK");
  await submit();
  expect(history).toHaveBeenLastCalledWith(null, "", "/pair/ABCDE-FGHJK");
  expect(page().textContent).toContain("Host가 연결되면 마저 연결됩니다");
  expect(replace).not.toHaveBeenCalled();
});

test("an app whose bridge handshake fails requires an update", async () => {
  vi.mocked(nativeEnvironment).mockRejectedValueOnce(
    new Error("설치된 Stoa 앱을 업데이트해야 합니다."),
  );
  await render(pairingPath);
  expect(page().textContent).toContain("앱 업데이트가 필요합니다");
  expect(page().querySelector("form")).toBeNull();
  expect(redeem).not.toHaveBeenCalled();
});

test("an unregistered desktop or Android browser on /open attempts its distribution's app link once and preserves returnTo for browser registration", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0 Safari/537.36",
  );
  const paneId = "019c1234-5678-7abc-8def-0123456789ab";
  const openPath = `/open?paneId=${paneId}`;
  await render(openPath);
  const expectedAppLink = appOpenPaneLink(`${window.location.origin}${openPath}`, handoff);
  expect(expectedAppLink.startsWith("acme-stoa://open?link=")).toBe(true);
  expect(assign).toHaveBeenCalledExactlyOnceWith(expectedAppLink);
  expect(getByRole(page(), "heading", { name: "Stoa에서 패널 열기" })).toBeTruthy();

  await act(async () => getByRole(page(), "button", { name: "Stoa 앱에서 열기" }).click());
  expect(assign).toHaveBeenCalledTimes(2);
  expect(assign).toHaveBeenLastCalledWith(expectedAppLink);

  await act(async () => getByRole(page(), "button", { name: "이 브라우저 등록" }).click());
  expect(getByRole(page(), "heading", { name: "Stoa 시작하기" })).toBeTruthy();

  redeem.mockResolvedValueOnce({ result: joinedDevice, pending: false });
  const field = input("code");
  if (!field) throw new Error("The invitation code field is missing");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      field,
      window.location.origin + pairingPath,
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await submit();
  await submit();
  expect(replace).toHaveBeenCalledWith(openPath);
});

test("an unregistered native app on /open skips the app link and opens registration directly", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0 Safari/537.36",
  );
  const env = {
    protocolMajor: 2,
    protocolMinor: 0,
    shellVersion: "0.2.60",
    platform: "macos" as const,
    appOrigin: window.location.origin,
    capabilities: ["serversV1" as const, "deepLinkV1" as const],
  };
  vi.mocked(nativeEnvironment).mockResolvedValueOnce(env).mockResolvedValueOnce(env);
  await render("/open?paneId=019c1234-5678-7abc-8def-0123456789ab");
  expect(assign).not.toHaveBeenCalled();
  expect(getByRole(page(), "heading", { name: "Stoa 시작하기" })).toBeTruthy();
});

test("an unregistered iOS browser on /open skips the app link and opens registration directly", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
  );
  await render("/open?paneId=019c1234-5678-7abc-8def-0123456789ab");
  expect(assign).not.toHaveBeenCalled();
  expect(getByRole(page(), "heading", { name: "Stoa 시작하기" })).toBeTruthy();
});

test("a warm deep link arriving during registration becomes the post-registration destination", async () => {
  redeem.mockResolvedValueOnce({ result: joinedDevice, pending: false });
  await render("/");
  const warmPanePath = "/open?paneId=019c1234-5678-7abc-8def-0123456789cd";
  publishDeepLink(`${window.location.origin}${warmPanePath}`, "appUrlOpen");

  const field = input("code");
  if (!field) throw new Error("The invitation code field is missing");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      field,
      window.location.origin + pairingPath,
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await submit();
  await submit();
  expect(replace).toHaveBeenCalledWith(warmPanePath);
});

test("reloading during browser registration preserves the original Pane return destination in history state", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0 Safari/537.36",
  );
  const panePath = "/open?paneId=019c1234-5678-7abc-8def-0123456789ef";
  await render(panePath);
  await act(async () => getByRole(page(), "button", { name: "이 브라우저 등록" }).click());

  const field = input("code");
  if (!field) throw new Error("The invitation code field is missing");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      field,
      window.location.origin + pairingPath,
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await submit();
  expect((window.history.state as { stoaReturnTo?: string } | null)?.stoaReturnTo).toBe(panePath);

  // Simulate a full page reload on `/pair/ABCDE-FGHJK#...` while keeping `history.state`.
  const savedState = window.history.state;
  const rendered = root;
  if (rendered) await act(async () => rendered());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
  window.history.replaceState(savedState, "", pairingPath);
  vi.spyOn(window, "location", "get").mockReturnValue({
    ...window.location,
    href: window.location.href,
    origin: window.location.origin,
    pathname: window.location.pathname,
    search: window.location.search,
    hash: window.location.hash,
    replace,
    assign,
  } as Location);

  redeem.mockResolvedValueOnce({ result: joinedDevice, pending: false });
  const element = document.createElement("div");
  document.body.append(element);
  container = element;
  await act(async () => {
    root = mount(<App />, element);
  });
  await submit();
  expect(replace).toHaveBeenCalledWith(panePath);
});
