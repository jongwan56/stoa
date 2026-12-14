import { isLayoutMutation } from "./e2e/layout-mutation-command";
import type {
  AccessActivity,
  AccessDeviceList,
  AccessDeviceUpdate,
  AccessInvite,
  AccessInvitePreview,
  AccessInviteRequest,
  AccessRedeemRequest,
  AccessRedeemResult,
  AgentNotificationMode,
  AgentOutcomeHandle,
  AgentOutcomeRead,
  AgentPaneNotificationsUpdate,
  AgentSearchResult,
  AppHandoff,
  AuthStatus,
  ClientInstallationReceipt,
  ClientInstallationRequest,
  ClosedItemSearchResult,
  ClosedItemSummary,
  ConversationAction,
  ConversationState,
  DaemonMaintenance,
  DaemonMaintenanceAction,
  DaemonMaintenanceRequest,
  DeviceMessageList,
  DeviceMessageRequest,
  HostAgentInventory,
  HostAgentsRequest,
  HostDeliveryRequest,
  HostJobsRequest,
  HostJobsResponse,
  HostKeyView,
  HostPreviewOpenRequest,
  HostPreviewSession,
  HostRpcKind,
  HostRpcRequest,
  HostRpcResult,
  IdentityRename,
  IdentityRenameReceipt,
  IdentityView,
  InstallApproval,
  InstallApprovalRequest,
  InstallSessionPollResponse,
  InstallSessionSummary,
  KeyResetView,
  MutationReceipt,
  PairAccept,
  PairHelloRequest,
  PaneShareCreated,
  PaneShareCreateRequest,
  PaneShareList,
  PreviewAddress,
  SelfKeyEnvelope,
  ShareForkOpened,
  ShareOpenResult,
  ShareView,
  StoredIdentityView,
} from "./generated/v3-http-api.schema";
import type { AgentPaneStatus } from "./generated/v3-server-message.schema";
import {
  currentHostProjection,
  hostOf,
  hostOfShare,
  mutationHost,
  readableHosts,
  rememberClosedHost,
  rememberShareHost,
  requireHost,
} from "./host-operations";
import { text as localized } from "./i18n/text";
import type { PendingMutation } from "./mutation-outbox";
import { serverFetch } from "./protocol-guard";
import { recordTelemetry } from "./telemetry";

export type {
  AccessDevice,
  AccessInvite,
  AccessInviteRequest,
  AuthStatus,
  ClosedItemSummary,
  HostInvalidJobFile,
  HostJobDetail,
  HostJobRun,
  HostJobSummary,
  HostJobsAction,
  HostJobsResponse,
  HostPreviewSession,
  IdentityView,
  InstallSessionSummary,
  MutationReceipt,
  PaneShare,
  PaneShareLifetime,
  PaneShareMode,
  PreviewAddress,
  ShareView,
} from "./generated/v3-http-api.schema";

export class ApiConnectionError extends Error {}
export class ApiError extends Error {
  /** The Server's error code, such as `too_many_login_attempts`. */
  readonly code?: string;
  /** Seconds the Server asked to wait (`Retry-After`) before trying again. */
  readonly retryAfterSeconds?: number;
  constructor(
    message: string,
    public readonly status: number,
    details: { code?: string; retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.code = details.code;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

/** `Retry-After` as seconds from now: delta-seconds, or an HTTP date. */
export function retryAfterSeconds(value: string | null, now = Date.now()) {
  if (value === null) return undefined;
  if (/^\s*\d+\s*$/.test(value)) return Number(value);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - now) / 1000));
}

const redeemPath = "/api/access/redeem";
let tabDevice: string | null = null;
let deviceChanged = false;

export function bindTabDevice(deviceId: string | null) {
  tabDevice = deviceId;
}

function deviceInit(init: RequestInit, expected: string | null = tabDevice): RequestInit {
  if (deviceChanged)
    throw new ApiError(localized("requests.deviceChanged"), 409, {
      code: "device_changed",
    });
  return withDeviceHeader(init, expected);
}

function withDeviceHeader(init: RequestInit, expected: string | null): RequestInit {
  const headers = new Headers(init.headers);
  headers.set("X-Stoa-Device", expected ?? "none");
  return { ...init, headers };
}

async function deviceRequest<T>(
  path: string,
  init: RequestInit,
  expected?: string | null,
  timeoutMs?: number,
): Promise<T> {
  return request<T>(path, deviceInit(init, expected), timeoutMs);
}

function requestHeaders(init?: RequestInit): Headers {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return headers;
}

async function request<T>(
  path: string,
  init?: RequestInit,
  timeoutMs?: number,
  expectedHost?: string,
): Promise<T> {
  const controller = timeoutMs ? new AbortController() : null;
  const timeout = timeoutMs ? window.setTimeout(() => controller?.abort(), timeoutMs) : undefined;
  const started = performance.now();
  let status = "networkError";
  try {
    const response = await serverFetch(path, {
      credentials: "same-origin",
      ...init,
      ...(controller ? { signal: controller.signal } : {}),
      headers: requestHeaders(init),
    });
    status = String(response.status);
    const value: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      // The Server's error body is `{ code, message }`.
      const body =
        typeof value === "object" && value
          ? (value as {
              code?: unknown;
              message?: unknown;
              daemonId?: unknown;
              requestId?: unknown;
              detail?: unknown;
            })
          : {};
      if (path !== redeemPath && response.status === 409 && body.code === "device_changed")
        deviceChanged = true;
      let message =
        typeof body.message === "string"
          ? body.message
          : response.status >= 500
            ? localized("requests.serverNotResponding")
            : localized("requests.failed", { status: response.status });
      if (
        expectedHost &&
        body.daemonId === expectedHost &&
        typeof body.detail === "string" &&
        typeof body.requestId === "string"
      ) {
        const { openHostErrorDetail } = await import("./e2e/runtime");
        message = await openHostErrorDetail(expectedHost, body.detail, body.requestId).catch(
          () => message,
        );
      }
      throw new ApiError(message, response.status, {
        code: typeof body.code === "string" ? body.code : undefined,
        retryAfterSeconds: retryAfterSeconds(response.headers.get("Retry-After")),
      });
    }
    return value as T;
  } catch (error) {
    if (controller?.signal.aborted)
      throw new ApiConnectionError(localized("requests.responseUnconfirmed"));
    // `fetch` rejects with an engine-specific TypeError ("Failed to fetch", "Load failed") when the
    // request never reaches the Server.
    if (error instanceof TypeError)
      throw new ApiConnectionError(localized("requests.serverUnreachable"));
    throw error;
  } finally {
    window.clearTimeout(timeout);
    recordTelemetry("api.request", {
      durationMs: performance.now() - started,
      tags: { method: init?.method ?? "GET", route: telemetryRoute(path), status },
    });
  }
}

async function hostRequest<T>(
  daemonId: string | undefined,
  path: string,
  init?: RequestInit,
  timeoutMs?: number,
): Promise<T> {
  await requireHost(daemonId);
  return request<T>(path, init, timeoutMs, daemonId);
}

export async function sealedHostRpc<T>(
  daemonId: string,
  kind: HostRpcKind,
  fields: Record<string, unknown>,
  resultField: string,
  {
    paneId,
    ...options
  }: { paneId?: string; keepalive?: boolean; signal?: AbortSignal; headers?: HeadersInit } = {},
): Promise<T> {
  const { invalidateRelayHostKey, loadRelayHostKey } = await import("./e2e/enrollment");
  const { openValue, sealValue } = await import("./e2e/values");
  const { openHostErrorDetail, openSealedHostValue } = await import("./e2e/runtime");
  const requestId = crypto.randomUUID();
  for (let attempt = 0; ; attempt++) {
    await requireHost(daemonId);
    const { root, generation } = await loadRelayHostKey(daemonId);
    const purpose = `rpc.${kind}`;
    const sealed = await sealValue(root, daemonId, generation, purpose, { ...fields, requestId });
    try {
      const reply = await request<HostRpcResult>(`/api/daemons/${daemonId}/rpc`, {
        method: "POST",
        body: JSON.stringify({ requestId, kind, paneId, sealed } satisfies HostRpcRequest),
        ...options,
      });
      if (reply.requestId !== requestId)
        throw new Error(localized("requests.hostReply.idMismatch"));
      const expected = `${purpose}.result`;
      let opened: unknown;
      if (reply.sealed.startsWith(`e1.${generation}.${expected}.`)) {
        opened = await openValue(root, daemonId, generation, expected, reply.sealed);
      } else {
        const replyValue = await openSealedHostValue(daemonId, reply.sealed);
        if (replyValue.purpose !== expected)
          throw new Error(localized("requests.hostReply.wrongPurpose"));
        opened = replyValue.clear;
      }
      const response = opened as Record<string, unknown> | null;
      if (response?.requestId !== requestId)
        throw new Error(localized("requests.hostReply.sealedIdMismatch"));
      if (typeof response.detail === "string")
        throw new Error(await openHostErrorDetail(daemonId, response.detail, requestId));
      if (typeof response.error === "string") throw new Error(response.error);
      if (!(resultField in response) || response[resultField] == null)
        throw new Error(localized("requests.hostReply.empty"));
      return response[resultField] as T;
    } catch (error) {
      if (attempt === 0 && error instanceof ApiError && error.code === "key_generation_stale") {
        invalidateRelayHostKey(daemonId);
        continue;
      }
      throw error;
    }
  }
}

export function telemetryRoute(path: string) {
  const pathname = path.split("?", 1)[0] ?? "unknown";
  if (pathname === "/api/install-sessions/pending") return pathname;
  return pathname
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ":id")
    .replace(/\/install-sessions\/[^/]+/g, "/install-sessions/:id")
    .replace(/\/client-installations\/[^/]+/g, "/client-installations/:id");
}

export function draftDevice() {
  return deviceChanged ? null : tabDevice;
}
export const api = {
  draftEnrollment: (device: string, body: unknown) =>
    deviceRequest<{
      commitment?: string;
      history?: string;
      offers?: { from: string; sealed: string }[];
      orphaned?: boolean;
      pair?: boolean;
      envelope?: string;
      members?: Array<{ id: string; key: string; proof: string }>;
    }>("/api/access/draft-keys", { method: "POST", body: JSON.stringify(body) }, device, 30000),
  personalDraft: (device: string, pane: string, body: unknown) =>
    deviceRequest<{
      revision: number;
      operation?: string;
      claim?: string;
      sealed?: string;
      data?: string;
      refresh?: boolean;
      missingParts?: boolean;
      commitment?: string;
    }>(
      `/api/panes/${encodeURIComponent(pane)}/personal-draft`,
      { method: "POST", body: JSON.stringify(body) },
      device,
      30000,
    ),
  async closedItems(): Promise<ClosedItemSummary[]> {
    const stored =
      await request<import("./generated/v3-http-api.schema").StoredClosedItem[]>(
        "/api/closed-items",
      );
    if (!stored.length) return [];
    const { storedReaders } = await import("./e2e/stored-state");
    const read = await storedReaders();
    const opened = await Promise.allSettled(
      stored.map(async (item) => {
        const summary = (await read(
          item.daemonId,
          "closed.summary",
          item.summary,
        )) as ClosedItemSummary;
        rememberClosedHost(item.id, item.daemonId);
        return {
          ...summary,
          id: item.id,
          daemonId: item.daemonId,
          kind: item.kind,
          paneCount: item.paneCount,
          closedAt: item.closedAt,
        };
      }),
    );
    return opened.flatMap((item) => (item.status === "fulfilled" ? [item.value] : []));
  },
  /** The closed items whose agent conversations hold a word of `query`, with the excerpts their
   * Hosts found. */
  async closedItemSearch(query: string) {
    const daemonIds = await readableHosts();
    if (!daemonIds.length) return { items: [] };
    const found = await Promise.allSettled(
      daemonIds.map((daemonId) =>
        sealedHostRpc<ClosedItemSearchResult>(daemonId, "searchClosedItems", { query }, "result"),
      ),
    );
    return {
      items: found.flatMap((result) => (result.status === "fulfilled" ? result.value.items : [])),
    };
  },
  /** Marks the finished turn `completionKey` of an Agent Pane handled, or takes that back. */
  handleAgentOutcome: (paneId: string, completionKey: string, handled: boolean) =>
    hostRequest<AgentPaneStatus>(
      hostOf(paneId, "pane"),
      `/api/panes/${encodeURIComponent(paneId)}/agent-outcome`,
      {
        method: "POST",
        body: JSON.stringify({ completionKey, handled } satisfies AgentOutcomeHandle),
      },
    ),
  /** Marks the finished turn `completionKey` of an Agent Pane read or unread for this person. */
  setAgentOutcomeRead: (paneId: string, completionKey: string, read: boolean) =>
    hostRequest<AgentPaneStatus>(
      hostOf(paneId, "pane"),
      `/api/panes/${encodeURIComponent(paneId)}/agent-outcome/read`,
      {
        method: "POST",
        body: JSON.stringify({ completionKey, read } satisfies AgentOutcomeRead),
      },
    ),
  /** Changes which notifications a Root Agent Pane delivers to Desktop and Android devices. */
  setPaneNotifications: (paneId: string, notifications: AgentNotificationMode) =>
    hostRequest<AgentPaneStatus>(
      hostOf(paneId, "pane"),
      `/api/panes/${encodeURIComponent(paneId)}/notifications`,
      {
        method: "POST",
        body: JSON.stringify({ notifications } satisfies AgentPaneNotificationsUpdate),
      },
    ),
  async updateHostProfile(daemonId: string, name: string, expectedRevision: number) {
    await requireHost(daemonId);
    const { loadRelayHostKey } = await import("./e2e/enrollment");
    const { sealProfile } = await import("./e2e/stored-values");
    const profile = await sealProfile(await loadRelayHostKey(daemonId), name);
    await request<void>(`/api/daemons/${encodeURIComponent(daemonId)}/profile`, {
      method: "POST",
      body: JSON.stringify({ profile, expectedRevision }),
    });
  },
  async identities(signal?: AbortSignal): Promise<IdentityView[]> {
    const rows = await request<StoredIdentityView[]>("/api/identities", { signal });
    const { openStoredIdentities } = await import("./e2e/stored-state");
    return openStoredIdentities(rows);
  },
  async renameIdentity(id: string, title: string | null, expectedRevision: number) {
    const daemonId = hostOf(id, "identity");
    await requireHost(daemonId);
    if (!daemonId) throw new Error(localized("requests.hostMissing"));
    const { loadRelayHostKey } = await import("./e2e/enrollment");
    const { sealValue } = await import("./e2e/values");
    const key = await loadRelayHostKey(daemonId);
    const text = title?.trim() || null;
    if (text && ([...text].length > 80 || /\p{Cc}/u.test(text)))
      throw new Error(localized("requests.titleInvalid"));
    const sealed =
      text === null
        ? null
        : await sealValue(key.root, daemonId, key.generation, "identity.manualTitle", text);
    return request<IdentityRenameReceipt>(
      "/api/identities",
      {
        method: "POST",
        body: JSON.stringify({ id, title: sealed, expectedRevision } satisfies IdentityRename),
      },
      undefined,
      daemonId,
    );
  },
  authStatus: () => request<AuthStatus>("/api/auth/status"),
  /** Where this Server's pages hand links to the apps of its distribution. */
  appHandoff: () => request<AppHandoff>("/api/app-handoff"),
  logout: (deviceId: string) =>
    deviceRequest<AuthStatus>("/api/auth/logout", { method: "POST", body: "{}" }, deviceId),
  forgetDeviceSession: (deviceId: string) =>
    deviceRequest<AuthStatus>("/api/auth/forget-session", { method: "POST", body: "{}" }, deviceId),
  /** Registers this browser or app with an invitation code. */
  redeemAccess: (redeem: AccessRedeemRequest, expectedDevice: string | null) =>
    request<AccessRedeemResult>(
      redeemPath,
      withDeviceHeader({ method: "POST", body: JSON.stringify(redeem) }, expectedDevice),
    ),
  createAccessInvite: async (
    invite: Pick<AccessInviteRequest, "kind" | "daemonId">,
    deviceId: string,
  ): Promise<AccessInvite & { skippedHosts?: string[]; presented?: () => Promise<void> }> => {
    const { createKeyInvitation } = await import("./e2e/enrollment");
    const daemons = invite.kind === "device" ? (await api.bootstrap()).daemons : [];
    const ids =
      invite.kind === "device"
        ? daemons.map(({ id }) => id)
        : invite.daemonId
          ? [invite.daemonId]
          : [];
    const result = await createKeyInvitation(deviceId, invite.kind, ids);
    return {
      ...result,
      skippedHosts: daemons
        .filter(({ id }) => result.skippedHostIds.includes(id))
        .map(({ name }) => name),
    };
  },
  storeAccessInvite: (invite: AccessInviteRequest, deviceId: string) =>
    deviceRequest<AccessInvite>(
      "/api/access/invites",
      {
        method: "POST",
        body: JSON.stringify(invite),
      },
      deviceId,
    ),
  pendingKeyReset: (daemonId: string) =>
    request<KeyResetView | null>(`/api/daemons/${daemonId}/key-resets`),
  requestKeyReset: (daemonId: string) =>
    deviceRequest<void>(`/api/daemons/${daemonId}/request-key-reset`, {
      method: "POST",
      body: "{}",
    }),
  decideKeyReset: (resetId: string, approve: boolean) =>
    deviceRequest<KeyResetView>(`/api/key-resets/${resetId}/${approve ? "approve" : "deny"}`, {
      method: "POST",
      body: "{}",
    }),
  hostKeyView: (daemonId: string) =>
    request<HostKeyView>(`/api/daemons/${daemonId}/key-generations`),
  sendPairHello: (daemonId: string, inviteId: string, hello: PairHelloRequest) =>
    deviceRequest<void>(
      `/api/daemons/${daemonId}/pairings/${inviteId}`,
      {
        method: "POST",
        body: JSON.stringify(hello),
      },
      hello.deviceId,
    ),
  pairResult: (daemonId: string, inviteId: string) =>
    request<PairAccept | null>(`/api/daemons/${daemonId}/pairings/${inviteId}`),
  /** A sibling confirmation or delivery to another of the person's remembered devices. */
  sendDeviceMessage: (message: DeviceMessageRequest, deviceId: string) =>
    deviceRequest<void>(
      "/api/access/device-messages",
      { method: "POST", body: JSON.stringify(message) },
      deviceId,
    ),
  deviceMessages: () => request<DeviceMessageList>("/api/access/device-messages"),
  acknowledgeDeviceMessage: (id: string, deviceId: string) =>
    deviceRequest<void>(
      `/api/access/device-messages/${encodeURIComponent(id)}/ack`,
      { method: "POST", body: "{}" },
      deviceId,
    ),
  uploadSelfEnvelope: (daemonId: string, envelope: SelfKeyEnvelope, deviceId: string) =>
    deviceRequest<void>(
      `/api/daemons/${daemonId}/envelopes/self`,
      {
        method: "POST",
        body: JSON.stringify(envelope),
      },
      deviceId,
    ),
  sendHostDelivery: (daemonId: string, delivery: HostDeliveryRequest, deviceId: string) =>
    deviceRequest<void>(
      `/api/daemons/${daemonId}/deliveries`,
      {
        method: "POST",
        body: JSON.stringify(delivery),
      },
      deviceId,
    ),
  accessDevices: (daemonId: string, signal?: AbortSignal) =>
    request<AccessDeviceList>(`/api/access/devices?daemonId=${encodeURIComponent(daemonId)}`, {
      signal,
    }),
  revokeAccessDevice: (deviceId: string) =>
    deviceRequest<void>(`/api/access/devices/${encodeURIComponent(deviceId)}/revoke`, {
      method: "POST",
      body: "{}",
    }),
  updateAccessDevice: (update: AccessDeviceUpdate) =>
    deviceRequest<void>("/api/access/devices/self", {
      method: "POST",
      body: JSON.stringify(update),
    }),
  readNotifications: (paneId: string, through: number) =>
    hostRequest<void>(
      hostOf(paneId, "pane"),
      `/api/panes/${paneId}/notifications/read`,
      deviceInit({
        method: "POST",
        body: JSON.stringify(through),
      }),
    ),
  desktopPresence: (feed: string, active: boolean, sequence: number, idleMs?: number) =>
    deviceRequest<void>("/api/notifications/presence", {
      method: "POST",
      body: JSON.stringify({
        feed,
        active,
        ...(idleMs !== undefined ? { idleMs } : {}),
        sequence,
      }),
      keepalive: !active,
    }),
  async accessActivity(activity: AccessActivity) {
    const init = deviceInit({ method: "POST", body: JSON.stringify(activity) });
    if (activity.paneId) await requireHost(hostOf(activity.paneId, "pane"));
    return request<void>("/api/access/activity", init, 1500);
  },
  /** Makes a share link of a Root Agent Pane; its URL is told only now. */
  async createPaneShare(paneId: string, share: Pick<PaneShareCreateRequest, "mode" | "lifetime">) {
    const daemonId = hostOf(paneId, "pane");
    await requireHost(daemonId);
    if (!daemonId) throw new Error(localized("requests.hostMissing"));
    const { issueShare } = await import("./e2e/share-keys");
    return issueShare(daemonId, paneId, share);
  },
  storePaneShare: (paneId: string, share: PaneShareCreateRequest) =>
    request<PaneShareCreated>(`/api/panes/${encodeURIComponent(paneId)}/shares`, {
      method: "POST",
      body: JSON.stringify(share),
    }),
  async paneShares(paneId: string, signal?: AbortSignal) {
    const daemonId = hostOf(paneId, "pane");
    const list = await hostRequest<PaneShareList>(
      daemonId,
      `/api/panes/${encodeURIComponent(paneId)}/shares`,
      { signal },
    );
    if (daemonId) for (const share of list.shares) rememberShareHost(share.id, daemonId);
    return list;
  },
  async daemonShares(daemonId: string, signal?: AbortSignal) {
    const list = await hostRequest<PaneShareList>(
      daemonId,
      `/api/daemons/${encodeURIComponent(daemonId)}/shares`,
      { signal },
    );
    for (const share of list.shares) rememberShareHost(share.id, daemonId);
    return list;
  },
  revokePaneShare: (shareId: string) =>
    hostRequest<void>(hostOfShare(shareId), `/api/shares/${encodeURIComponent(shareId)}/revoke`, {
      method: "POST",
      body: "{}",
    }),
  /** Makes this browser a guest of a share link; a write link needs `guestName`. */
  openShare: (token: string, guestName?: string) =>
    request<ShareOpenResult>("/api/shares/open", {
      method: "POST",
      body: JSON.stringify({ token, ...(guestName ? { guestName } : {}) }),
    }),
  shareView: (shareId: string, signal?: AbortSignal) =>
    request<ShareView>(`/api/shares/${encodeURIComponent(shareId)}`, { signal }),
  /** Opens the share of a Pane this guest forked from its share. */
  openShareFork: (shareId: string, paneId: string) =>
    request<ShareForkOpened>(
      `/api/shares/${encodeURIComponent(shareId)}/forks/${encodeURIComponent(paneId)}/open`,
      { method: "POST", body: "{}" },
    ),
  async bootstrap(): Promise<import("./e2e/stored-state").OpenedBootstrap> {
    const value = await request<import("./generated/v3-http-api.schema").BootstrapSnapshot>(
      "/api/bootstrap",
      undefined,
      15_000,
    );
    const { openBootstrap } = await import("./e2e/stored-state");
    const snapshot = await openBootstrap(value);
    if (snapshot.sealedRuntime?.length) {
      const { openSealedRuntime } = await import("./e2e/runtime");
      await Promise.allSettled(
        snapshot.sealedRuntime.map(async ({ daemonId, sealed }) => {
          const report = await openSealedRuntime(daemonId, sealed);
          switch (report.purpose) {
            case "runtime.terminalCommands":
              snapshot.terminalCommands ??= [];
              snapshot.terminalCommands.push({ daemonId, commands: report.clear });
              break;
            case "runtime.terminalDirectories":
              snapshot.terminalDirectories ??= [];
              snapshot.terminalDirectories.push({ daemonId, directories: report.clear });
              break;
            case "runtime.hostAgents":
              snapshot.hostAgents ??= [];
              snapshot.hostAgents.push({ daemonId, inventory: report.clear });
              break;
            case "runtime.backgroundTasks": {
              const owners = new Set(
                snapshot.tabs
                  .filter((tab) =>
                    snapshot.workspaces.some(
                      (workspace) =>
                        workspace.id === tab.workspaceId && workspace.daemonId === daemonId,
                    ),
                  )
                  .flatMap((tab) => Object.keys(tab.panes)),
              );
              for (const status of snapshot.agentStatuses ?? []) {
                if (owners.has(status.paneId))
                  status.backgroundTasks = report.clear[status.paneId] ?? [];
              }
              break;
            }
          }
        }),
      );
    }
    return snapshot;
  },
  mutationResult: (clientId: string, mutationId: string) =>
    request<MutationReceipt | null>(
      `/api/mutations/${encodeURIComponent(clientId)}/${encodeURIComponent(mutationId)}`,
    ),
  async mutate({ targetDaemonId, ...mutation }: PendingMutation) {
    const daemonId = targetDaemonId ?? mutationHost(mutation.command);
    await requireHost(daemonId);
    const command = mutation.command;
    const submit = (wire: unknown) =>
      request<MutationReceipt>(
        "/api/mutations",
        { method: "POST", body: JSON.stringify(wire) },
        15_000,
        daemonId,
      );
    if (isLayoutMutation(command)) {
      if (!daemonId) throw new Error(localized("requests.hostMissing"));
      const { encodeLayoutMutation } = await import("./e2e/layout-mutation");
      return submit(
        await encodeLayoutMutation(
          { ...mutation, command },
          async () => (await import("./e2e/enrollment")).loadRelayHostKey(daemonId),
          ({ newPaneId, content, sourcePaneId }) =>
            sealedHostRpc(daemonId, "preparePane", { newPaneId, content }, "pane", {
              paneId: sourcePaneId,
            }),
        ),
      );
    }
    let wire: unknown = command;
    if (command.type === "tabOpenWorkPane" || command.type === "tabReplaceRootAgentWithDraft") {
      const state = currentHostProjection();
      if (!daemonId || !state) throw new Error(localized("requests.workHostMissing"));
      const sourcePaneId =
        command.type === "tabOpenWorkPane" ? command.sourcePaneId : command.paneId;
      const source = Object.values(state.tabs)
        .map((tab) => tab.panes[sourcePaneId])
        .find(Boolean)?.content;
      if (
        !source ||
        (source.type !== "rootAgent" &&
          source.type !== "subagentProjection" &&
          source.type !== "work")
      ) {
        throw new Error(localized("requests.workSourceMissing"));
      }
      const { target, cwd, ...structure } = command;
      if (command.type === "tabOpenWorkPane" && (command.newWorkspaceId || command.newTabId)) {
        const draft = target as { kind?: string } | null;
        if (draft?.kind !== "draft") throw new Error(localized("requests.draftOnlyWorkspace"));
      }
      const [{ loadRelayHostKey }, { sealPaneContent }] = await Promise.all([
        import("./e2e/enrollment"),
        import("./e2e/stored-state"),
      ]);
      if (command.type === "tabReplaceRootAgentWithDraft") {
        const draft = target as { kind?: string; placement?: unknown } | null;
        if (source.type !== "rootAgent" || draft?.kind !== "draft" || draft.placement !== undefined)
          throw new Error(localized("requests.draftOnlyAgent"));
      }
      const content = await sealPaneContent(await loadRelayHostKey(daemonId), {
        type: "work",
        sourcePaneId,
        cwd,
        target,
        provider: source.provider,
      });
      wire = { ...structure, content };
    }
    if (
      command.type === "workspaceDelete" ||
      command.type === "tabDelete" ||
      command.type === "tabClosePane" ||
      command.type === "tabReplaceRootAgentWithDraft"
    ) {
      const projection = currentHostProjection();
      if (!daemonId || !projection) throw new Error(localized("requests.closeHostMissing"));
      const [{ closedSummary, closingPaneIds }, { loadRelayHostKey }, { sealValue }] =
        await Promise.all([
          import("./e2e/closed-summary"),
          import("./e2e/enrollment"),
          import("./e2e/values"),
        ]);
      const ids = closingPaneIds(projection, command);
      const contexts: Record<string, string> = {};
      const directories: Record<string, string> = {};
      const capture = async () => {
        for (let start = 0; start < ids.length; start += 256) {
          const result = await sealedHostRpc<{
            contexts: Record<string, string>;
            directories: Record<string, string>;
          }>(
            daemonId,
            "captureClosedContexts",
            { paneIds: ids.slice(start, start + 256) },
            "result",
          ).catch(() => null);
          if (result) {
            Object.assign(contexts, result.contexts);
            Object.assign(directories, result.directories);
          }
        }
      };
      const [key, identities] = await Promise.all([
        loadRelayHostKey(daemonId),
        api.identities(),
        capture(),
      ]);
      const summary = await sealValue(
        key.root,
        daemonId,
        key.generation,
        "closed.summary",
        closedSummary(projection, command, identities, directories),
      );
      wire = { ...(wire as object), summary, contexts };
    }
    return submit({ ...mutation, command: wire });
  },
  pendingInstalls: (signal?: AbortSignal) =>
    request<InstallSessionSummary[]>("/api/install-sessions/pending", { signal }),
  /** Approves a waiting Host. A new Host approved from its link sends the link's proof and the
   * pairing it starts; a relink, or a Host whose install sent no verifier, sends nothing. */
  /** What an invitation does and from whom, before it is used. */
  previewInvite: (code: string, verifier: string) =>
    request<AccessInvitePreview>("/api/access/invites/preview", {
      method: "POST",
      body: JSON.stringify({ code, verifier }),
    }),
  approveInstall: (userCode: string, link?: InstallApprovalRequest) =>
    request<InstallApproval>(`/api/install-sessions/${encodeURIComponent(userCode)}/approve`, {
      method: "POST",
      ...(link ? { body: JSON.stringify(link) } : {}),
    }),
  denyInstall: (userCode: string) =>
    request<InstallSessionPollResponse>(
      `/api/install-sessions/${encodeURIComponent(userCode)}/deny`,
      {
        method: "POST",
        body: "{}",
      },
    ),
  registerClientInstallation: (installation: ClientInstallationRequest) =>
    deviceRequest<ClientInstallationReceipt>("/api/client-installations", {
      method: "POST",
      body: JSON.stringify(installation),
    }),
  revokeClientInstallation: (installationId: string) =>
    deviceRequest<ClientInstallationReceipt>(
      `/api/client-installations/${encodeURIComponent(installationId)}/revoke`,
      { method: "POST", body: "{}" },
    ),
  /** What the Host's open Agent conversations hold of `query`: excerpts by Pane. A Host that is
   * offline or cannot search answers with none. */
  agentSearch: (daemonId: string, query: string) =>
    sealedHostRpc<AgentSearchResult>(daemonId, "searchAgents", { query }, "result"),
  hostAgents: (daemonId: string, action: HostAgentsRequest["action"]) =>
    sealedHostRpc<HostAgentInventory>(
      daemonId,
      "hostAgents",
      { action },
      "inventory",
      action.type === "updateCli" ? { headers: { "X-Stoa-Cli-Update": "1" } } : {},
    ),
  hostJobs: (daemonId: string, action: HostJobsRequest["action"]) =>
    sealedHostRpc<HostJobsResponse>(daemonId, "hostJobs", { action }, "response"),
  conversation: (daemonId: string, action: ConversationAction, keepalive = false) =>
    sealedHostRpc<ConversationState>(daemonId, "conversation", { action }, "state", { keepalive }),
  /** Opens an authenticated browser preview origin for a loopback HTTP URL on `daemonId`. */
  openHostPreview: (daemonId: string, url: string, embedded?: boolean, nativePane?: boolean) =>
    hostRequest<HostPreviewSession>(
      daemonId,
      `/api/daemons/${encodeURIComponent(daemonId)}/preview`,
      {
        method: "POST",
        body: JSON.stringify({ url, embedded, nativePane } satisfies HostPreviewOpenRequest),
      },
    ),
  async previewAddress(daemonId: string, paneId: string): Promise<PreviewAddress> {
    const response = await sealedHostRpc<{ type: "address"; address?: string }>(
      daemonId,
      "previewAddress",
      { action: { type: "getAddress", paneId } },
      "response",
      { paneId },
    );
    return { supported: true, address: response.address };
  },
  async savePreviewAddress(daemonId: string, paneId: string, address: string) {
    await sealedHostRpc(
      daemonId,
      "previewAddress",
      { action: { type: "setAddress", paneId, address } },
      "response",
      { keepalive: true, paneId },
    );
  },
  terminalWebRtc: (
    daemonId: string,
    paneId: string,
    attachmentId: string,
    offerSdp: string,
    signal?: AbortSignal,
  ) =>
    sealedHostRpc<string>(
      daemonId,
      "openTerminalWebRtc",
      {
        paneId,
        attachmentId,
        offerSdp,
      },
      "answerSdp",
      { signal, paneId },
    ),
  hostPreviewStatus: (daemonId: string, id: string) =>
    hostRequest<void>(
      daemonId,
      `/api/daemons/${encodeURIComponent(daemonId)}/preview/${encodeURIComponent(id)}`,
    ),
  closeHostPreview: (daemonId: string, id: string) =>
    hostRequest<void>(
      daemonId,
      `/api/daemons/${encodeURIComponent(daemonId)}/preview/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
        keepalive: true,
      },
    ),
  async startDaemonMaintenance(daemonId: string, action: DaemonMaintenanceAction) {
    // An old Daemon must be upgradable before it can negotiate any Host keys.
    if (action !== "upgrade") await requireHost(daemonId);
    return request<DaemonMaintenance>(`/api/daemons/${encodeURIComponent(daemonId)}/maintenance`, {
      method: "POST",
      body: JSON.stringify({ action } satisfies DaemonMaintenanceRequest),
    });
  },
  /** Force-moves a single Root Agent Pane from an outdated Agent Host slot onto the current one. */
  forceMoveAgentPane: (daemonId: string, paneId: string) =>
    hostRequest<void>(
      daemonId,
      `/api/daemons/${encodeURIComponent(daemonId)}/agent-panes/${encodeURIComponent(paneId)}/move-host`,
      { method: "POST", body: "{}" },
    ),
  /** Removes this person's devices from a Host while keeping the Host and its Workspaces on the
   * Server. */
  leaveDaemon: (daemonId: string) =>
    deviceRequest<void>(`/api/daemons/${encodeURIComponent(daemonId)}/leave`, {
      method: "POST",
      body: "{}",
    }),
};
