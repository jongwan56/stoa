import { type Child, signal, untrack } from "@stoa/view";
import { Button } from "@/ui/button";
import { ApiError, type PaneShare, type ShareView } from "../api";
import type { PaneShareCreateRequest } from "../generated/v3-http-api.schema";
import type { ShareRoute } from "../share-route";
import { HostSharesSettings, PaneShareDialog } from "./pane-shares";
import { type ConnectSocket, ShareApp, type ShareSurface } from "./share-page";

type ShareFixtureMode = "read" | "write" | "entry" | "offline" | "unavailable" | "manage";

const SHARE_ID = "00000000-0000-7000-8000-000000000901";
const HOST_ID = "00000000-0000-7000-8000-000000000902";
const PANE_ID = "00000000-0000-7000-8000-000000000903";

const noopConnectSocket: ConnectSocket = (() => {
  throw new Error("fixture socket should not be opened");
}) as unknown as ConnectSocket;

function initialMode(): ShareFixtureMode {
  const value = new URLSearchParams(window.location.search).get("shareFixtures");
  return value === "write" ||
    value === "entry" ||
    value === "offline" ||
    value === "unavailable" ||
    value === "manage"
    ? value
    : "read";
}

function mountSampleSurface(surface: ShareSurface | null) {
  if (surface?.kind !== "conversation") return;
  const host = document.createElement("div");
  host.className = "mx-auto flex w-full max-w-2xl flex-1 flex-col gap-4 p-6";
  const banner = document.createElement("p");
  banner.className = "rounded-xl bg-field px-4 py-3 text-meta text-muted-foreground";
  banner.textContent = surface.readOnly
    ? "읽기 전용 공유 대화 미리보기입니다. 게스트는 대화와 하위 대화를 볼 수 있습니다."
    : "입력 가능 공유 대화 미리보기입니다. 게스트가 메시지를 보내고 승인에 답할 수 있습니다.";
  const userBubble = document.createElement("article");
  userBubble.className = "self-end rounded-2xl rounded-tr-none bg-interactive-pressed px-4 py-3";
  userBubble.textContent = "최근 배포에서 실패한 마이그레이션 검사를 정리해 주세요.";
  const answer = document.createElement("article");
  answer.className = "text-ui text-foreground";
  answer.textContent =
    "마이그레이션 번호 순서와 destructive DDL 주석 검사를 추가했고, 단위 테스트 6건이 통과했습니다.";
  host.append(banner, userBubble, answer);
  surface.element.replaceChildren(host);
}

function GuestShareView(props: { mode: Exclude<ShareFixtureMode, "manage"> }): Child {
  const current = props.mode;
  const route: ShareRoute =
    current === "entry" || current === "unavailable"
      ? { kind: "link", token: `fixture-${current}` }
      : { kind: "conversation", shareId: SHARE_ID };

  const secret = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  if (route.kind === "link")
    window.history.replaceState(null, "", `${location.pathname}#${secret}`);
  else sessionStorage.setItem(`stoa.share.secret/${SHARE_ID}`, secret);
  const view: ShareView = {
    id: SHARE_ID,
    paneId: PANE_ID,
    mode: current === "write" || current === "entry" ? "write" : "read",
    keyShareId: SHARE_ID,
    expiresAt: "2026-01-22T10:30:00.000Z",
    hostOnline: current !== "offline",
  };

  return (
    <ShareApp
      initialRoute={route}
      surface={mountSampleSurface}
      connectSocket={noopConnectSocket}
      replaceAddress={() => {}}
      openShare={async (_token, guestName) => {
        if (current === "unavailable") {
          throw new ApiError("만료된 링크입니다.", 404);
        }
        if (!guestName) return { status: "nameRequired" };
        return { status: "opened", shareId: SHARE_ID };
      }}
      shareView={async () => {
        if (current === "unavailable") {
          throw new ApiError("만료된 링크입니다.", 404);
        }
        return view;
      }}
    />
  );
}

function ShareManagementView(): Child {
  const dialogOpen = signal(true);
  let seq = 2;
  let shares: PaneShare[] = [
    {
      id: "00000000-0000-7000-8000-000000000911",
      paneId: PANE_ID,
      hint: "9a7f",
      mode: "read",
      createdAt: "2026-01-15T09:00:00.000Z",
      expiresAt: "2026-01-22T09:00:00.000Z",
      guests: [{ openedAt: "2026-01-15T09:05:00.000Z", lastSeenAt: "2026-01-15T10:15:00.000Z" }],
    },
    {
      id: "00000000-0000-7000-8000-000000000912",
      paneId: PANE_ID,
      hint: "3c4e",
      mode: "write",
      createdAt: "2026-01-15T09:30:00.000Z",
      expiresAt: "2026-01-16T09:30:00.000Z",
      guests: [
        {
          name: "김팀원",
          openedAt: "2026-01-15T09:35:00.000Z",
          lastSeenAt: "2026-01-15T10:20:00.000Z",
        },
      ],
    },
  ];
  const load = async () => ({ shares: [...shares] });
  const create = async (
    _paneId: string,
    request: Pick<PaneShareCreateRequest, "mode" | "lifetime">,
  ) => {
    const id = `00000000-0000-7000-8000-${String(920 + seq++).padStart(12, "0")}`;
    const hint = id.slice(-4);
    const created: PaneShare = {
      id,
      paneId: PANE_ID,
      hint,
      mode: request.mode,
      createdAt: "2026-01-15T10:30:00.000Z",
      expiresAt: "2026-01-22T10:30:00.000Z",
      guests: [],
    };
    shares = [created, ...shares];
    return {
      share: created,
      presented: async () => {},
      url: `https://stoa.example/s/fixture-${hint}`,
    };
  };
  const revoke = async (shareId: string) => {
    shares = shares.filter((entry) => entry.id !== shareId);
  };

  return (
    <div class="mx-auto grid w-full max-w-2xl gap-4 p-6 pt-12">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-title font-semibold">Host 공유 관리</h2>
        <Button variant="outline" size="sm" onClick={() => dialogOpen.set(true)}>
          공유 만들기 대화상자 열기
        </Button>
      </div>
      <HostSharesSettings
        hostId={HOST_ID}
        describePane={() => "마이그레이션 검사 개선"}
        load={load}
        revoke={revoke}
      />
      <PaneShareDialog
        paneId={PANE_ID}
        open={dialogOpen}
        onOpenChange={dialogOpen.set}
        canShare={true}
        load={load}
        create={create}
        revoke={revoke}
      />
    </div>
  );
}

export default function ShareFixture(): Child {
  const mode = signal<ShareFixtureMode>(initialMode());

  return (
    <div class="min-h-dvh bg-background text-foreground">
      <nav
        aria-label="Share Fixture 상태"
        class="fixed top-2 right-4 z-50 flex flex-wrap gap-2 rounded-xl border bg-surface p-2 shadow-layer-popover"
      >
        {(["read", "write", "entry", "offline", "unavailable", "manage"] as const).map((item) => (
          <Button
            variant={() => (mode() === item ? "default" : "outline")}
            size="xs"
            onClick={() => mode.set(item)}
          >
            {item}
          </Button>
        ))}
      </nav>
      {() => {
        const current = mode();
        return untrack(() =>
          current === "manage" ? <ShareManagementView /> : <GuestShareView mode={current} />,
        );
      }}
    </div>
  );
}
