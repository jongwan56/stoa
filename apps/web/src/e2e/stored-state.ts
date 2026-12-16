import type { PaneContent, PaneOrigin } from "../generated/v3-bootstrap.schema";
import { isHtmlBrowserTarget } from "../html-file-target";
import { text as localized } from "../i18n/text";
import { paneIdsInLayout } from "../pane-layout";
import { recordTelemetry } from "../telemetry";
import { utf8, uuid } from "./bytes";
import { defaultTabName, defaultWorkspaceName } from "./placement-names";
import { type HostValueWriter, sealHostValue } from "./stored-values";
import { openValue, sealedTag } from "./values";

type PaneStructure =
  | { type: "work"; sourcePaneId: string; hostPreview?: boolean }
  | { type: "browser"; hostPreview: boolean }
  | { type: "git" }
  | { type: "terminal" }
  | { type: "rootAgent"; sessionBound: boolean }
  | { type: "subagentProjection"; parentPaneId: string };

export interface StoredPaneContent {
  structure: PaneStructure;
  sealed: string | null;
  sessionTag: string | null;
  subagentTag: string | null;
}

type KeyForGeneration = (generation: number) => CryptoKey | undefined;
const sealedHeader = /^e1\.([1-9][0-9]*)\./;
const pendingSessionPrefix = "stoa-pending:";
const controlCharacter = /\p{Cc}/u;

export function readStoredValue(
  daemonId: string,
  keys: KeyForGeneration,
  purpose: string,
  value: string,
): Promise<unknown> {
  const generation = Number(sealedHeader.exec(value)?.[1]);
  const key = keys(generation);
  if (!key) throw new Error(localized("keys.hostKeyNotFound"));
  return openValue(key, daemonId, generation, purpose, value);
}

export async function sealPaneContent(
  key: HostValueWriter,
  pane: PaneContent,
  parentOrigin?: string,
): Promise<StoredPaneContent> {
  const tag = (purpose: string, ...fields: ReturnType<typeof utf8>[]) =>
    sealedTag(key.root, key.daemonId, key.generation, purpose, ...fields);
  const stored = async (
    structure: PaneStructure,
    value: unknown,
    {
      sessionTag = null,
      subagentTag = null,
    }: Partial<Pick<StoredPaneContent, "sessionTag" | "subagentTag">> = {},
  ): Promise<StoredPaneContent> => ({
    structure,
    sealed: value === null ? null : await sealHostValue(key, "pane.content", value),
    sessionTag,
    subagentTag,
  });
  switch (pane.type) {
    case "terminal":
      return stored({ type: "terminal" }, null);
    case "git":
      return stored({ type: "git" }, { path: checkedPath(pane.path) });
    case "browser":
      if (controlCharacter.test(pane.url) || utf8(pane.url).length > 4096)
        throw new Error(localized("keys.stored.badAddress"));
      return stored({ type: "browser", hostPreview: pane.hostPreview === true }, { url: pane.url });
    case "work":
      if (!pane.cwd.trim()) throw new Error(localized("keys.stored.badDirectory"));
      return stored(
        {
          type: "work",
          sourcePaneId: pane.sourcePaneId,
          hostPreview: isHtmlBrowserTarget(pane.target),
        },
        {
          provider: pane.provider ? checkedProvider(pane.provider) : "",
          cwd: checkedPath(pane.cwd),
          target: checkedWorkTarget(pane.target),
        },
      );
    case "rootAgent": {
      const provider = checkedProvider(pane.provider);
      const providerSessionId = pane.providerSessionId ?? null;
      const origin = checkedPaneOrigin(pane.origin);
      const sessionTag =
        providerSessionId && !providerSessionId.startsWith(pendingSessionPrefix)
          ? await tag("tag.session", utf8(provider), utf8(providerSessionId))
          : null;
      return stored(
        { type: "rootAgent", sessionBound: sessionTag !== null },
        { provider, providerSessionId, ...(origin ? { origin } : {}) },
        { sessionTag },
      );
    }
    case "subagentProjection": {
      const provider = checkedProvider(pane.provider);
      return stored(
        { type: "subagentProjection", parentPaneId: pane.parentPaneId },
        { provider, providerSubagentId: pane.providerSubagentId },
        {
          subagentTag: await tag(
            "tag.subagent",
            uuid(parentOrigin ?? pane.parentPaneId),
            utf8(provider),
            utf8(pane.providerSubagentId),
          ),
        },
      );
    }
  }
}

function checkedWorkTarget(target: unknown) {
  if (typeof target !== "object" || target === null || Array.isArray(target))
    throw new Error(localized("keys.stored.badLayout"));
  const value = target as Record<string, unknown>;
  const text = (item: unknown, limit: number) =>
    typeof item === "string" &&
    item.trim().length > 0 &&
    utf8(item).length <= limit &&
    !controlCharacter.test(item);
  const line = (item: unknown) =>
    item === undefined ||
    (typeof item === "number" && Number.isInteger(item) && item > 0 && item <= 0xffffffff);
  const setup = value.setup as Record<string, unknown> | null | undefined;
  const validSetup =
    setup === undefined ||
    (setup !== null &&
      typeof setup === "object" &&
      !Array.isArray(setup) &&
      text(setup.provider, 16384) &&
      text(setup.cwd, 16384));
  const resume = value.resume as Record<string, unknown> | null | undefined;
  const validResume =
    resume === undefined ||
    (resume !== null &&
      typeof resume === "object" &&
      !Array.isArray(resume) &&
      typeof resume.all === "boolean" &&
      (resume.query === undefined || text(resume.query, 4096)));
  const valid =
    value.kind === "file"
      ? text(value.path, 16384) && line(value.lineStart) && line(value.lineEnd)
      : value.kind === "files"
        ? value.path === undefined || text(value.path, 16384)
        : value.kind === "draft" &&
          text(value.draftId, 512) &&
          Array.isArray(value.attachments) &&
          validSetup &&
          validResume &&
          (value.placement === undefined || value.placement === "workspace");
  if (!valid || utf8(JSON.stringify(target)).length > 16 * 1024 * 1024)
    throw new Error(localized("keys.stored.badLayout"));
  return target;
}

function checkedProvider(provider: string) {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(provider))
    throw new Error(localized("keys.stored.unknownProvider"));
  return provider;
}

function checkedPath(path: string) {
  if (utf8(path).length > 16384 || controlCharacter.test(path))
    throw new Error(localized("keys.stored.badPath"));
  return path;
}

function checkedPaneOrigin(raw: unknown): PaneOrigin | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw))
    throw new Error(localized("keys.stored.sealInvalid"));
  const value = raw as Record<string, unknown>;
  const checkedText = (item: unknown, limit: number) => {
    if (
      typeof item !== "string" ||
      item.trim().length === 0 ||
      utf8(item).length > limit ||
      controlCharacter.test(item)
    )
      throw new Error(localized("keys.stored.sealInvalid"));
    return item;
  };
  switch (value.type) {
    case "job": {
      const jobId = checkedText(value.jobId, 512);
      const jobName =
        value.jobName === undefined || value.jobName === null
          ? undefined
          : checkedText(value.jobName, 512);
      return jobName ? { type: "job", jobId, jobName } : { type: "job", jobId };
    }
    case "agent":
      return { type: "agent", paneId: checkedText(value.paneId, 128) };
    case "assistant":
      return { type: "assistant" };
    default:
      throw new Error(localized("keys.stored.sealInvalid"));
  }
}

export async function openPaneContent(
  daemonId: string,
  keys: KeyForGeneration,
  pane: StoredPaneContent,
): Promise<PaneContent> {
  return openPane(pane, (value) => readStoredValue(daemonId, keys, "pane.content", value));
}

async function openPane(
  pane: { structure: PaneStructure; sealed?: string | null },
  read: (value: string) => Promise<unknown>,
): Promise<PaneContent> {
  const structure = pane.structure;
  if (structure.type === "terminal") {
    if (pane.sealed != null) throw new Error(localized("keys.stored.sealMismatch"));
    return { type: "terminal" };
  }
  if (pane.sealed == null) throw new Error(localized("keys.stored.sealMissing"));
  const value = await read(pane.sealed);
  if (typeof value !== "object" || value === null)
    throw new Error(localized("keys.stored.sealInvalid"));
  const fields = value as Record<string, unknown>;
  const text = (key: string) => {
    const value = fields[key];
    if (typeof value !== "string") throw new Error(localized("keys.stored.sealInvalid"));
    return value;
  };
  switch (structure.type) {
    case "git":
      return { type: "git", path: text("path") };
    case "browser":
      return { ...structure, url: text("url") };
    case "work":
      return {
        type: "work",
        sourcePaneId: structure.sourcePaneId,
        provider: text("provider"),
        cwd: text("cwd"),
        target: fields.target,
      };
    case "rootAgent": {
      const origin = checkedPaneOrigin(fields.origin);
      return {
        type: "rootAgent",
        provider: text("provider"),
        providerSessionId: fields.providerSessionId === null ? null : text("providerSessionId"),
        ...(origin ? { origin } : {}),
      };
    }
    case "subagentProjection":
      return {
        ...structure,
        provider: text("provider"),
        providerSubagentId: text("providerSubagentId"),
      };
  }
}

export async function storedReaders() {
  const { api } = await import("../api");
  const { keyStore } = await import("./key-store");
  const { syncHostKeys } = await import("./enrollment");
  const { device } = await api.authStatus();
  if (!device) throw new Error(localized("keys.stored.deviceRequired"));
  const reads = new Map<string, ReturnType<typeof keyStore.relayHost>>();
  const refreshes = new Map<string, Promise<void>>();
  return async (daemonId: string, purpose: string, value?: string | null) => {
    if (value == null) return null;
    const generation = Number(sealedHeader.exec(value)?.[1]);
    let loading = reads.get(daemonId);
    if (!loading) {
      loading = keyStore.relayHost(device.id, daemonId);
      reads.set(daemonId, loading);
    }
    let key = (await loading)?.keys[generation]?.key;
    if (!key) {
      let refresh = refreshes.get(daemonId);
      if (!refresh) {
        refresh = syncHostKeys(daemonId, device).then(() => undefined);
        refreshes.set(daemonId, refresh);
      }
      await refresh;
      key = (await keyStore.relayHost(device.id, daemonId))?.keys[generation]?.key;
    }
    return readStoredValue(daemonId, () => key, purpose, value);
  };
}

export async function openStoredIdentities(
  rows: import("../generated/v3-http-api.schema").StoredIdentityView[],
): Promise<import("../generated/v3-http-api.schema").IdentityView[]> {
  if (!rows.length) return [];
  const read = await storedReaders();
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = groups.get(row.daemonId) ?? [];
    group.push(row);
    groups.set(row.daemonId, group);
  }
  const opened = await Promise.allSettled(
    [...groups.values()].map((group) =>
      Promise.all(
        group.map(async ({ id, daemonId, revision, fields }) => {
          const [title, description, manualTitle, nativeTitle] = await Promise.all([
            read(daemonId, "identity.aiTitle", fields.aiTitle),
            read(daemonId, "identity.aiDescription", fields.aiDescription),
            read(daemonId, "identity.manualTitle", fields.manualTitle),
            read(daemonId, "identity.nativeTitle", fields.nativeTitle),
          ]);
          const text = (value: unknown) => {
            if (value === null || typeof value === "string") return value;
            throw new Error(localized("keys.stored.badTitle"));
          };
          return {
            id,
            revision,
            title: text(title),
            description: text(description),
            manualTitle: text(manualTitle),
            nativeTitle: text(nativeTitle),
            nativeTitleNamed: fields.nativeTitleNamed,
          };
        }),
      ),
    ),
  );
  return opened.flatMap((group) => (group.status === "fulfilled" ? group.value : []));
}

function openText(value: unknown): string | null {
  if (value === null || typeof value === "string") return value;
  throw new Error(localized("keys.stored.badName"));
}

/** Client-only information used to reload a projection once its missing Host keys arrive: the
 * Hosts whose profile or Workspaces did not open. */
export type OpenedBootstrap = import("../generated/v3-bootstrap.schema").BootstrapSnapshot & {
  unopenedHosts?: readonly string[];
};

export async function openBootstrap(
  stored: import("../generated/v3-http-api.schema").BootstrapSnapshot,
): Promise<OpenedBootstrap> {
  const read = await storedReaders();
  // A Host paired a moment ago can be listed before its key arrives; its name opens on the read
  // that follows the key.
  const unnamedHosts = new Set<string>();
  const daemons = await Promise.all(
    stored.daemons.map(async ({ profile, ...host }) => {
      let opened: { name: string } | null = null;
      if (profile) {
        try {
          opened = (await read(host.id, "host.profile", profile)) as typeof opened;
        } catch {
          unnamedHosts.add(host.id);
          recordTelemetry("host.profile_unopened", { tags: { daemonId: host.id } });
        }
      }
      return {
        ...host,
        name: (opened as { name: string } | null)?.name ?? localized("keys.unnamedHost"),
      };
    }),
  );
  const tabsByWorkspace = new Map<string, (typeof stored.tabs)[number][]>();
  for (const tab of stored.tabs) {
    const tabs = tabsByWorkspace.get(tab.workspaceId) ?? [];
    tabs.push(tab);
    tabsByWorkspace.set(tab.workspaceId, tabs);
  }
  const nextPosition = new Map<string, number>();
  const groups = await Promise.allSettled(
    stored.workspaces.map(async (workspace) => {
      const host = workspace.daemonId;
      const position = nextPosition.get(host) ?? 0;
      nextPosition.set(host, position + 1);
      const name =
        openText(await read(host, "workspace.name", workspace.name)) ??
        defaultWorkspaceName(workspace.forked === true, position);
      const tabs = await Promise.all(
        (tabsByWorkspace.get(workspace.id) ?? []).map(async (tab) => {
          const entries = await Promise.all(
            Object.values(tab.panes).map(async ({ id, content }) => {
              const opened = await openPane(content, (value) => read(host, "pane.content", value));
              return [id, { id, content: opened }] as const;
            }),
          );
          const panes = Object.fromEntries(entries);
          const first = paneIdsInLayout(tab.layout)[0];
          return {
            ...tab,
            name:
              openText(await read(host, "tab.name", tab.name)) ??
              defaultTabName(tab.forked === true, first ? panes[first] : undefined),
            panes,
          };
        }),
      );
      return { workspace: { ...workspace, name }, tabs };
    }),
  );
  const workspaces = groups.flatMap((group) =>
    group.status === "fulfilled" ? [group.value.workspace] : [],
  );
  const tabs = groups.flatMap((group) => (group.status === "fulfilled" ? group.value.tabs : []));
  const visible = new Set(workspaces.map((workspace) => workspace.id));
  const unopenedHosts = [
    ...new Set([
      ...unnamedHosts,
      ...stored.workspaces
        .filter((_, index) => groups[index]?.status === "rejected")
        .map((workspace) => workspace.daemonId),
    ]),
  ];
  return {
    ...stored,
    ...(unopenedHosts.length ? { unopenedHosts } : {}),
    daemons,
    workspaces,
    tabs,
    workspaceIndex: {
      ...stored.workspaceIndex,
      workspaceIds: stored.workspaceIndex.workspaceIds.filter((id) => visible.has(id)),
    },
  };
}
