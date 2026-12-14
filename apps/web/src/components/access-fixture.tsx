import { type Child, signal, untrack } from "@stoa/view";
import { Button } from "@/ui/button";
import type { AccessDevice } from "../api";
import { HostDevicesSettings } from "./access-settings";

type AccessMode = "member" | "temporary";

const HOST_ID = "00000000-0000-7000-8000-000000000601";

const INITIAL_DEVICES: AccessDevice[] = [
  {
    id: "dev-laptop",
    name: "MacBook Pro",
    kind: "device",
    createdAt: "2026-01-10T09:00:00.000Z",
    lastActiveAt: "2026-01-15T10:25:00.000Z",
    current: true,
    own: true,
    notifyAll: false,
  },
  {
    id: "dev-phone",
    name: "Galaxy Fold",
    kind: "device",
    createdAt: "2026-01-11T12:00:00.000Z",
    lastActiveAt: "2026-01-15T09:40:00.000Z",
    current: false,
    own: true,
    notifyAll: false,
  },
  {
    id: "dev-teammate",
    name: "김팀원 · Studio Mac",
    kind: "device",
    createdAt: "2026-01-12T15:00:00.000Z",
    lastActiveAt: "2026-01-15T08:15:00.000Z",
    current: false,
    own: false,
    notifyAll: false,
  },
  {
    id: "dev-temp",
    name: "임시 브라우저",
    kind: "temporary",
    createdAt: "2026-01-15T09:50:00.000Z",
    lastActiveAt: "2026-01-15T10:10:00.000Z",
    current: false,
    own: false,
    notifyAll: false,
  },
];

function initialMode(): AccessMode {
  return new URLSearchParams(window.location.search).get("accessFixtures") === "temporary"
    ? "temporary"
    : "member";
}

export default function AccessFixture(): Child {
  const mode = signal<AccessMode>(initialMode());
  let inviteSeq = 1;
  let devices: AccessDevice[] = INITIAL_DEVICES.map((item) => ({ ...item }));

  const devicesForMode = (current: AccessMode): AccessDevice[] =>
    devices.map((item) =>
      current === "temporary"
        ? {
            ...item,
            current: item.id === "dev-temp",
          }
        : item,
    );

  const load = async () => ({ devices: devicesForMode(untrack(mode)) });
  const invite = async () => {
    const suffix = String(inviteSeq++).padStart(5, "2");
    const code = `GUEST-${suffix}`;
    return {
      inviteId: code,
      code,
      url: `https://stoa.example/pair/${code}#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
      expiresAt: "2026-01-15T10:40:00.000Z",
    };
  };
  const revoke = async (deviceId: string) => {
    devices = devices.filter((entry) => entry.id !== deviceId);
  };

  return (
    <main class="min-h-dvh bg-background p-6 text-foreground">
      <div class="mx-auto grid max-w-2xl gap-4">
        <header class="flex flex-wrap items-center justify-between gap-3">
          <div class="grid gap-1">
            <h1 class="text-title font-semibold">Access & Invites Fixture</h1>
            <p class="text-meta text-muted-foreground">
              기기 목록, 다른 사람 초대 코드 생성, 등록 해제 확인 대화상자를 서버 없이 검증합니다.
            </p>
          </div>
          <div class="flex gap-2">
            {(["member", "temporary"] as const).map((item) => (
              <Button
                variant={() => (mode() === item ? "default" : "outline")}
                size="sm"
                onClick={() => mode.set(item)}
              >
                {item}
              </Button>
            ))}
          </div>
        </header>
        {() => {
          const current = mode();
          return untrack(() => (
            <HostDevicesSettings
              hostId={HOST_ID}
              deviceId="fixture-device"
              canInvite={current === "member"}
              load={load}
              invite={invite}
              revoke={revoke}
            />
          ));
        }}
      </div>
    </main>
  );
}
