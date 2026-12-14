// @vitest-environment jsdom
import { type MaybeAccessor, mount, signal } from "@stoa/view";
import { afterEach, describe, expect, test, vi } from "vitest";
import { type AccessDevice, ApiError, api } from "../api";
import type { DaemonProjection } from "../generated/v3-server-message.schema";
import * as nativeBridge from "../native-bridge";
import { SettingsPage } from "./settings-page";

const host: DaemonProjection = {
  id: "host-1",
  name: "Team Mac",
  revision: 3,
  status: "online",
};

function device(patch: Partial<AccessDevice>): AccessDevice {
  return {
    id: "laptop",
    name: "Laptop",
    kind: "device",
    createdAt: "2026-11-08T14:00:00.000Z",
    lastActiveAt: "2026-11-08T14:30:00.000Z",
    current: true,
    own: true,
    notifyAll: false,
    ...patch,
  };
}

const laptop = device({});
const phone = device({ id: "phone", name: "Phone", current: false });
const cafe = device({ id: "cafe", name: "Cafe PC", kind: "temporary", current: false, own: false });

let unmount: () => void;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Runs `fn`, then lets the promises it started settle. */
const act = async (fn: () => unknown) => {
  await fn();
  await tick();
};
async function render(
  route: "device" | "host" | "index",
  current: MaybeAccessor<AccessDevice>,
  callbacks: {
    onDeviceChanged?: () => Promise<void>;
    onLogout?: () => Promise<void>;
    onLeaveHost?: (host: DaemonProjection) => Promise<void>;
  } = {},
) {
  const container = document.createElement("div");
  document.body.append(container);
  unmount = mount(
    <SettingsPage
      route={route === "host" ? { section: "host", hostId: host.id } : { section: route }}
      settings={{
        revision: 0,
        theme: "system",
        terminalTheme: "app",
        terminalFontFamily: "monospace",
        terminalFontSize: 14,
        webLinks: "pane",
      }}
      hosts={[host]}
      versions={null}
      device={current}
      onDeviceChanged={callbacks.onDeviceChanged}
      onLogout={callbacks.onLogout ?? vi.fn(async () => undefined)}
      onSave={async () => undefined}
      onUpdateHost={async () => undefined}
      onLeaveHost={callbacks.onLeaveHost}
      onNavigate={() => undefined}
      onExit={() => undefined}
    />,
    container,
  );
  await tick();
  return container;
}

function button(label: string, scope: ParentNode = document) {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
    (candidate) =>
      candidate.textContent?.includes(label) || candidate.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`missing button ${label}`);
  return found;
}

describe("device settings", () => {
  afterEach(() => {
    unmount();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  test("Host settings list devices, invite, unregister, and leave from my devices", async () => {
    const load = vi
      .spyOn(api, "accessDevices")
      .mockResolvedValueOnce({ devices: [laptop, phone, cafe] })
      .mockResolvedValueOnce({ devices: [laptop, phone] });
    const invite = vi.spyOn(api, "createAccessInvite").mockImplementation(async () => {
      const code = "ABCDE-FGHJK";
      return {
        inviteId: code,
        code,
        url: `https://stoa.example.com/pair/${code}`,
        expiresAt: "2026-11-08T15:00:00.000Z",
      };
    });
    const revoke = vi.spyOn(api, "revokeAccessDevice").mockResolvedValue(undefined);
    const onLeaveHost = vi.fn(async () => undefined);
    const container = await render("host", laptop, { onLeaveHost });
    expect(load).toHaveBeenCalledWith(host.id, expect.any(AbortSignal));
    expect(container.textContent).toContain("Cafe PC");
    expect(container.textContent).toContain("임시 접속");
    expect(container.textContent).toContain("stoa daemon uninstall --purge");
    expect(container.textContent).toContain("내 기기에서 제거");
    expect(container.textContent).not.toContain("이 Host 삭제");
    // The device itself leaves from You and this device, not from the Host's list.
    expect(() => button("Laptop 등록 해제", container)).toThrow();

    // Host settings invite another person to this Host.
    const inviteOther = button("다른 사람 초대 만들기", container);
    expect(() => button("내 기기 초대 만들기", container)).toThrow();
    expect(inviteOther.textContent?.trim()).toBe("초대 만들기");
    await act(async () => inviteOther.click());
    expect(invite).toHaveBeenLastCalledWith(
      { kind: "daemon", daemonId: host.id },
      expect.any(String),
    );
    expect(container.textContent).toContain("ABCDE-FGHJK");

    // Revoking external devices leaves a solo Host; leaving from my devices stays available.
    await act(async () => button("Cafe PC 등록 해제", container).click());
    await act(async () =>
      button(
        "등록 해제",
        document.querySelector('[role="alertdialog"][data-open]') ?? document,
      ).click(),
    );
    expect(revoke).toHaveBeenCalledWith("cafe");
    expect(container.textContent).not.toContain("Cafe PC");

    await act(async () => button("내 기기에서 제거", container).click());
    const leaveDialog = document.querySelector('[role="alertdialog"][data-open]');
    expect(leaveDialog?.textContent).toContain("Team Mac Host를 내 기기에서 제거할까요?");
    await act(async () => button("내 기기에서 제거", leaveDialog ?? document).click());
    expect(onLeaveHost).toHaveBeenCalledWith(host);
  });

  test("installed apps can open their Server chooser from the shared Host install guide", async () => {
    vi.spyOn(nativeBridge, "nativeEnvironment").mockResolvedValue({
      protocolMajor: 2,
      protocolMinor: 0,
      shellVersion: "0.2.60",
      platform: "macos",
      appOrigin: window.location.origin,
      capabilities: ["serversV1"],
    });
    const open = vi.spyOn(nativeBridge, "openNativeServerList").mockResolvedValue(undefined);
    const container = await render("index", laptop);
    await act(() => button("Host 추가", container).click());
    const dialog = document.querySelector('[role="dialog"][data-open]');
    expect(dialog?.querySelector('[role="combobox"]')).not.toBeNull();
    expect(dialog?.textContent).toContain("Host 설치 안내");
    await act(() => button("Server 목록", dialog ?? document).click());
    expect(open).toHaveBeenCalledOnce();
  });

  test("a temporary device only looks at a Host's devices and cannot leave", async () => {
    vi.spyOn(api, "accessDevices").mockResolvedValue({
      devices: [laptop, { ...cafe, current: true, own: true }].map((entry) =>
        entry.id === "laptop" ? { ...entry, current: false, own: false } : entry,
      ),
    });
    const container = await render("host", { ...cafe, current: true, own: true });
    expect(container.textContent).toContain("임시 접속에서는 초대할 수 없습니다");
    expect(container.textContent).toContain("임시 접속에서는 Host를 제거할 수 없습니다");
    expect(() => button("다른 사람 초대 만들기", container)).toThrow();
    expect(() => button("내 기기 초대 만들기", container)).toThrow();
    expect(() => button("Laptop 등록 해제", container)).toThrow();
    expect(() => button("내 기기에서 제거", container)).toThrow();
  });

  test("devices show as their person's, without repeating a name already in them", async () => {
    vi.spyOn(api, "accessDevices").mockResolvedValue({
      devices: [
        { ...laptop, name: "지훈 Laptop", personName: "지훈" },
        { ...phone, personName: "지훈" },
        { ...cafe, personName: null },
      ],
    });
    const container = await render("host", { ...laptop, personName: "지훈" });
    expect(container.textContent).toContain("지훈의 Laptop");
    expect(container.textContent).toContain("지훈의 Phone");
    expect(container.textContent).not.toContain("지훈의 지훈");
    expect(container.textContent).toContain("Cafe PC");
  });

  test("You and this device exposes the person’s shared settings on remembered devices", async () => {
    const update = vi.spyOn(api, "updateAccessDevice").mockResolvedValue(undefined);
    const container = await render("device", { ...laptop, personName: "지훈" });
    const person = container.querySelector<HTMLInputElement>("#settings-person-name");
    if (!person) throw new Error("missing person name");
    expect(person.value).toBe("지훈");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        person,
        "이지훈",
      );
      person.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => person.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    expect(update).toHaveBeenLastCalledWith({ personName: "이지훈" });
    expect(container.textContent).toContain("지훈의 Laptop");
    unmount();
    document.body.innerHTML = "";
    const temporary = await render("device", {
      ...cafe,
      current: true,
      own: true,
      agentNotificationDefault: { mode: "questions", revision: 1 },
    });
    expect(temporary.querySelector("#settings-person-name")).toBeNull();
    expect(temporary.querySelector("#settings-agent-notification-default")).toBeNull();
    expect(temporary.querySelector("#settings-device-notify-all")).not.toBeNull();
  });

  test("You and this device applies the account notification default with its revision", async () => {
    const current = signal(device({ agentNotificationDefault: { mode: "all", revision: 3 } }));
    const update = vi
      .spyOn(api, "updateAccessDevice")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ApiError("다른 기기에서 알림 설정을 바꿨습니다.", 409));
    const onDeviceChanged = vi.fn(async () => {
      current.set(
        device({
          agentNotificationDefault: {
            mode: "questions",
            revision: 3 + onDeviceChanged.mock.calls.length,
          },
        }),
      );
    });
    const container = await render("device", current, { onDeviceChanged });
    const select = container.querySelector<HTMLButtonElement>(
      "#settings-agent-notification-default",
    );
    expect(select?.textContent).toContain("모든 완료");
    const choose = async (value: string) => {
      await act(() => select?.click());
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
        (option) => option.textContent === value,
      );
      if (!option) throw new Error(`Missing notification option ${value}`);
      await act(() => option.click());
    };
    await choose("질문·승인만");
    expect(update).toHaveBeenLastCalledWith({
      agentNotificationDefault: { mode: "questions", revision: 3 },
    });
    expect(select?.textContent).toContain("질문·승인만");
    await choose("모든 완료");
    expect(update).toHaveBeenLastCalledWith({
      agentNotificationDefault: { mode: "all", revision: 4 },
    });
    expect(select?.textContent).toContain("질문·승인만");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("다른 기기");
  });

  test("You and this device names the device, chooses its notifications and unregisters it", async () => {
    const update = vi.spyOn(api, "updateAccessDevice").mockResolvedValue(undefined);
    const invite = vi.spyOn(api, "createAccessInvite").mockResolvedValue({
      inviteId: "invite-1",
      code: "ABCDE-FGHJK",
      url: "https://stoa.example.com/pair/ABCDE-FGHJK",
      expiresAt: "2026-11-08T15:00:00.000Z",
    });
    const onLogout = vi.fn(async () => undefined);
    const container = await render("device", laptop, { onLogout });
    expect(container.textContent).not.toContain("로그아웃");
    const name = container.querySelector<HTMLInputElement>("#settings-device-name");
    if (!name) throw new Error("missing device name");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        name,
        "Work laptop",
      );
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => name.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    expect(update).toHaveBeenLastCalledWith({ name: "Work laptop" });
    expect(container.querySelector('label[for="settings-device-notify-all"]')?.textContent).toBe(
      "모든 에이전트 알림 받기",
    );
    expect(container.textContent).toContain("끄면 내가 요청한 작업의 알림만 받습니다.");
    expect(container.textContent).toContain(
      "켜면 이 기기가 쓰는 모든 Host에서 끝난 작업을 모두 알립니다.",
    );
    const notifyAll = container.querySelector<HTMLElement>("#settings-device-notify-all");
    await act(async () => notifyAll?.click());
    expect(update).toHaveBeenLastCalledWith({ notifyAll: true });

    await act(async () => button("초대 만들기", container).click());
    expect(invite).toHaveBeenCalledWith({ kind: "device" }, laptop.id);
    expect(container.textContent).toContain("ABCDE-FGHJK");

    await act(async () => button("등록 해제", container).click());
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("이 기기의 등록을 해제할까요?");
    await act(async () => button("등록 해제", dialog ?? document).click());
    expect(onLogout).toHaveBeenCalled();
  });
});
