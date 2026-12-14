import { type Child, signal } from "@stoa/view";
import { Button } from "@/ui/button";
import { Textarea } from "@/ui/textarea";
import { conversationAgents } from "../conversation";
import type {
  DaemonHostWaitReason,
  HostAgentInventory,
  HostAgentsAction,
} from "../generated/v3-http-api.schema";
import {
  type InstalledApp,
  installableRelease,
  type ReleaseDownload,
  type Releases,
} from "../releases";
import type { Versions } from "../versions";
import { AppVersionSettings } from "./app-releases";
import { FIXTURE_AGENTS } from "./conversation-fixture";
import { HostAgentsSettings } from "./host-agents-settings";
import { HostTitlesSettings } from "./host-titles-settings";
import { type StoaUpdate, StoaUpdateButton, stoaUpdate } from "./stoa-update";
import { HostVersionButton, HostVersionDetails } from "./version-info";

const sample: Versions = {
  server: { version: "0.2.0", commit: "abcdef012345" },
  web: { version: "0.3.0", commit: "abcdef012345", fingerprint: "version-fixture" },
  latestDaemon: { version: "0.3.0", checkedAt: 100 },
  daemons: {
    available: daemon("0.2.0", "available", 1, 2),
    current: daemon("0.3.0", "current", 0, 1),
  },
};

function daemon(
  version: string,
  update: "available" | "current",
  activeAgents: number,
  terminals: number,
): Versions["daemons"][string] {
  return {
    version,
    update,
    maintenance: null,
    activity: { activeAgents, terminals },
    hosts: [],
  };
}
const hosts = [
  { id: "available", name: "MacBook", status: "online" },
  { id: "current", name: "home-server", status: "online" },
  { id: "offline", name: "Offline Host", status: "offline" },
];
const RELEASE_FILES = "https://releases.stoa.example/downloads";
function release(
  product: ReleaseDownload["product"],
  platform: ReleaseDownload["platform"],
  version: string,
  name: string,
  size: number,
): ReleaseDownload {
  return {
    product,
    platform,
    version,
    name,
    size,
    sha256: "0f".repeat(32),
    url: `${RELEASE_FILES}/${name}`,
  };
}
/** The same Desktop release with the update package an installed app installs itself. */
function withUpdate(download: ReleaseDownload): ReleaseDownload {
  return {
    ...download,
    update: { url: `${download.url}.update`, signature: "c2lnbmF0dXJl" },
  };
}
const releases: Releases = {
  checkedAt: 1_700_000_000,
  downloads: [
    withUpdate(release("desktop", "macos-arm64", "0.2.60", "Stoa_0.2.60_aarch64.dmg", 15_308_390)),
    withUpdate(release("desktop", "windows-x64", "0.2.60", "Stoa_0.2.60_x64-setup.exe", 9_751_204)),
    release("android", "android", "0.2.24", "stoa-android-0.2.24.apk", 6_402_113),
    release(
      "daemon",
      "macos-arm64",
      "0.2.141",
      "stoa-daemon-0.2.141-macos-arm64.tar.gz",
      11_744_051,
    ),
  ],
};
/** General Settings version rows for installed apps and browsers. */
const APP_CASES: {
  label: string;
  app: InstalledApp | null;
  releases: Releases | null | undefined;
}[] = [
  {
    label: "앱에서 업데이트",
    app: { platform: "macos", shellVersion: "0.2.57", canUpdate: true },
    releases,
  },
  {
    label: "Windows 앱에서 업데이트",
    app: { platform: "windows", shellVersion: "0.2.57", canUpdate: true },
    releases,
  },
  {
    label: "Android 앱에서 업데이트",
    app: { platform: "android", shellVersion: "0.2.23", canUpdate: true },
    releases,
  },
  { label: "업데이트 가능", app: { platform: "macos", shellVersion: "0.2.57" }, releases },
  { label: "최신 버전", app: { platform: "windows", shellVersion: "0.2.60" }, releases },
  { label: "앞선 버전", app: { platform: "android", shellVersion: "0.2.25" }, releases },
  {
    label: "확인 불가",
    app: { platform: "android", shellVersion: "0.2.24" },
    releases: {
      ...releases,
      downloads: releases.downloads.filter((download) => download.product !== "android"),
    },
  },
  { label: "브라우저", app: null, releases },
  { label: "조회 실패", app: { platform: "macos", shellVersion: "0.2.57" }, releases: null },
  { label: "불러오는 중", app: { platform: "macos", shellVersion: "0.2.57" }, releases: undefined },
];
const WAIT_REASONS: { label: string; reason: DaemonHostWaitReason | null }[] = [
  { label: "작업", reason: "turn" },
  { label: "하위 작업", reason: "background" },
  { label: "재개 불가", reason: "notResumable" },
  { label: "되감기", reason: "rewind" },
  { label: "이전 Host 유지", reason: "openPanes" },
  { label: "호환 불가 이전 Host", reason: "incompatiblePanes" },
  { label: "Host 자리 없음", reason: "hostLimit" },
  { label: "준비", reason: "preparing" },
  { label: "알 수 없음", reason: "unknown" },
  { label: "이유 없음", reason: null },
];

/** A Daemon on the current release whose Agent Host still waits to be replaced. */
function waitingVersions(versions: Versions, reason: DaemonHostWaitReason | null): Versions {
  return {
    ...versions,
    daemons: {
      ...versions.daemons,
      waiting: {
        ...daemon("0.3.0", "current", 1, 2),
        hosts: [
          {
            kind: "agent",
            version: "0.2.0",
            generation: reason === "incompatiblePanes" ? 15 : 14,
            targetGeneration: 15,
            ...(reason === "incompatiblePanes" ? { compatibleGeneration: 15 } : {}),
            update: "automatic",
            waiting: reason
              ? {
                  reason,
                  paneId:
                    reason === "preparing" ||
                    reason === "unknown" ||
                    reason === "openPanes" ||
                    reason === "incompatiblePanes" ||
                    reason === "hostLimit"
                      ? null
                      : "pane",
                  paneCount:
                    reason === "openPanes" ||
                    reason === "incompatiblePanes" ||
                    reason === "hostLimit"
                      ? 3
                      : null,
                  since: Math.floor(Date.now() / 1000) - 15 * 60 * 60,
                }
              : null,
          },
          { kind: "terminal", generation: 3, targetGeneration: 3, update: "current" },
        ],
      },
    },
  };
}

export default function VersionFixtureView(): Child {
  const versions = signal<Versions | null>(sample);
  const waitReason = signal<DaemonHostWaitReason | null>("turn");
  const appCase = signal(APP_CASES[0]);
  const reload = signal(false);
  const offered = stoaUpdate(
    versions,
    () => appCase()?.app ?? null,
    () => {
      const current = appCase();
      return current?.app ? installableRelease(current.app, current.releases) : null;
    },
  );
  // The real reload lock cannot be undone without reloading, so the fixture stands in for it.
  const update = (): StoaUpdate | null => (reload() ? { kind: "reload" } : offered());
  return (
    <main class="mx-auto max-w-2xl p-4">
      <h1 class="mb-4 text-heading font-medium">버전 안내 검증</h1>
      <div class="my-3 flex flex-wrap gap-2">
        <Button
          variant={() => (reload() ? "default" : "outline")}
          size="sm"
          onClick={() => reload.set(!reload.peek())}
        >
          새로 고침 필요
        </Button>
      </div>
      <div class="grid gap-2 rounded-xl bg-background p-2">
        <div class="flex min-h-12 w-[260px] items-center gap-1" data-fixture="rail-footer">
          <span class="min-w-0 flex-1 px-2 text-meta text-muted-foreground">Mac Studio</span>
          <StoaUpdateButton update={update} />
        </div>
        <div class="flex w-[320px] items-center gap-1" data-fixture="drawer-footer">
          <span class="min-w-0 flex-1 px-2 text-meta text-muted-foreground">Mac Studio</span>
          <StoaUpdateButton update={update} drawer />
        </div>
      </div>
      <label for="fixture-draft">미전송 입력</label>
      <Textarea id="fixture-draft" defaultValue="저장하지 않은 메시지" />
      <div class="my-4 flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => versions.set(null)}>
          조회 실패 재현
        </Button>
        <Button variant="outline" onClick={() => versions.set(sample)}>
          조회 복구
        </Button>
        {hosts.map((host) => (
          <HostVersionButton versions={versions} host={host} />
        ))}
      </div>
      <div class="my-3 flex flex-wrap gap-2">
        {APP_CASES.map((option) => (
          <Button
            variant={() => (appCase() === option ? "default" : "outline")}
            size="sm"
            onClick={() => appCase.set(option)}
          >
            {option.label}
          </Button>
        ))}
      </div>
      <AppVersionSettings
        app={() => appCase()?.app ?? null}
        releases={() => appCase()?.releases}
        versions={versions}
      />
      <h2 class="mt-6 font-medium">업데이트 대기 상태</h2>
      <div class="my-3 flex flex-wrap gap-2">
        {WAIT_REASONS.map(({ label, reason }) => (
          <Button
            variant={() => (waitReason() === reason ? "default" : "outline")}
            size="sm"
            onClick={() => waitReason.set(reason)}
          >
            {label}
          </Button>
        ))}
      </div>
      <HostVersionDetails
        versions={() => {
          const current = versions();
          return current ? waitingVersions(current, waitReason()) : null;
        }}
        host={{ id: "waiting", name: "Mac mini", status: "online" }}
        describePane={(paneId) => (paneId === "pane" ? "stoa › 이미지 수정" : null)}
      />
      <HostAgentsFixture />
    </main>
  );
}

/** The title setting the fixture Host starts with: on, or with `&titles=off` a new Host's. */
function initialTitles(): HostAgentInventory["titles"] {
  const titles = new URLSearchParams(window.location.search).get("titles");
  return { enabled: titles !== "off", agent: "codex", effort: "low" };
}

/** A Host that applies settings actions to its own agents, as the Agent Host does. */
function HostAgentsFixture(): Child {
  const inventory = signal<HostAgentInventory>({
    titles: initialTitles(),
    agents: [
      { id: "claude", label: "Claude", enabled: true, available: true, custom: false },
      { id: "codex", label: "Codex", enabled: true, available: true, custom: false },
      { id: "antigravity", label: "Antigravity", enabled: true, available: true, custom: false },
      { id: "copilot", label: "Copilot", enabled: true, available: false, custom: false },
      {
        id: "kimi",
        label: "Kimi",
        enabled: false,
        available: true,
        custom: true,
        command: ["kimi", "acp"],
      },
      {
        id: "grok",
        label: "Grok",
        enabled: true,
        available: true,
        custom: true,
        command: ["grok", "agent", "stdio"],
      },
    ],
    searchPathError: "login shell did not return an exported PATH",
  });
  async function change(_hostId: string, action: HostAgentsAction) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const current = inventory.peek();
    let next = current;
    if (action.type === "refresh" || action.type === "updateCli") {
      next = {
        ...current,
        agents: current.agents.map((agent) =>
          agent.id === "codex"
            ? {
                ...agent,
                cli: {
                  installed: action.type === "refresh" ? "0.170.0" : "0.177.0",
                  latest: "0.177.0",
                  updater: "Homebrew",
                  path: "/opt/homebrew/bin/codex",
                  outdated: action.type === "refresh",
                },
              }
            : agent,
        ),
      };
    } else if (action.type === "setEnabled")
      next = {
        ...current,
        agents: current.agents.map((agent) =>
          agent.id === action.id ? { ...agent, enabled: action.enabled } : agent,
        ),
      };
    else if (action.type === "setTitles") next = { ...current, titles: action.titles };
    else if (action.type === "remove")
      next = { ...current, agents: current.agents.filter((agent) => agent.id !== action.id) };
    else if (action.type === "addCustom") {
      if (action.label === "실패") throw new Error("Host가 이 명령을 저장하지 못했습니다.");
      const id = action.label.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "agent";
      next = {
        ...current,
        agents: [
          ...current.agents,
          {
            id,
            label: action.label,
            enabled: true,
            available: false,
            custom: true,
            command: action.command,
          },
        ],
      };
    }
    inventory.set(next);
    return next;
  }
  const loadAgents = async (hostId: string) => {
    conversationAgents(hostId).set({ status: "ready", entries: FIXTURE_AGENTS });
  };
  return [
    <HostAgentsSettings hostId="fixture" online inventory={inventory} change={change} />,
    <HostTitlesSettings
      hostId="fixture"
      online
      inventory={inventory}
      change={change}
      loadAgents={loadAgents}
    />,
  ];
}
