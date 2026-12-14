import type {
  AccessInvite,
  AccessInviteRequest,
  AccessRedeemRequest,
  DeviceMessageRequest,
  HostDeliveryRequest,
  PairHelloRequest,
  PaneShareCreated,
  PaneShareCreateRequest,
  SelfKeyEnvelope,
} from "../generated/v3-http-api.schema";
import { text } from "../i18n/text";

export const DEVICE_KEY_DATABASE = "stoa.e2e";
export const LOGOUT_KEY_CLEANUP = "stoa.e2e.logoutKeyCleanup";

const storeName = "keys";

interface DeviceKeys {
  deviceId: string;
  pair: CryptoKeyPair;
}

export interface HostKey {
  key: CryptoKey;
  commitment: string;
}

export interface HostKeys {
  identityKey: string;
  keys: Record<number, HostKey>;
}

export interface PendingPair {
  code: string;
  daemonId: string;
  hello: PairHelloRequest;
  confirmKey: CryptoKey;
  delivered: boolean;
  expiresAt: number;
}

export interface RedeemIntent {
  expiresAt: number;
  request: AccessRedeemRequest & { intentId: string };
  pair: CryptoKeyPair;
  confirmKey: CryptoKey;
  ringKey: CryptoKey;
  /** A remembered device's key for confirming the link's creator as a sibling. */
  siblingKey?: CryptoKey;
}

export interface RingHostWork {
  daemonId: string;
  keys: HostKeys;
  envelopes: SelfKeyEnvelope[];
  introduction?: HostDeliveryRequest;
  /** The ring brought keys this device did not hold when it arrived, so the Host passes on to
   * its siblings. Decided then, since this device's own envelopes may store them before the ring
   * finishes. */
  gained: boolean;
}

export interface RingUnit {
  index: number;
  work?: RingHostWork;
}

export interface PendingRing {
  expiresAt: number;
  id: string;
  revision?: string;
  deviceId: string;
  daemonIds: string[];
  sealed: string;
  ringKey: CryptoKey;
  units?: RingUnit[];
  /** An Add a device ring's key for confirming its creator as a sibling, until it is opened. */
  siblingKey?: CryptoKey;
  /** The device the ring came from, which gets none of its Hosts back. */
  from?: string;
}

/** A new Host this device approved from its link, kept until the Server's answer is, so a lost
 * answer is asked for again with the same pairing. */
export interface PendingApproval {
  code: string;
  deviceId: string;
  inviteId: string;
  redeemProof: string;
  confirmKey: CryptoKey;
  expiresAt: number;
}

/** One of this person's devices whose public key an Add a device link confirmed. */
export interface Sibling {
  deviceId: string;
  encryptionKey: string;
}

/** An Add a device link this device made, awaiting the confirmation of the device that opens it. */
export interface SiblingLink {
  link: string;
  siblingKey: CryptoKey;
  expiresAt: number;
}

/** A Host this device gained, to pass on to its siblings except the one it came from. */
export interface SiblingShare {
  daemonId: string;
  except: string | null;
}

export interface PendingHostInvitation {
  daemonId: string;
  deviceId: string;
  expiresAt: number;
  issue: AccessInviteRequest & { intentId: string };
  seed: CryptoKey;
  request: HostDeliveryRequest;
  receipt?: AccessInvite;
  delivered: boolean;
}

export interface NotificationInstallation {
  installationId: string;
  notificationKey: string;
  /** The language its notices are written in. */
  language: string;
  completed: string[];
}

export interface NotificationKeyDelivery {
  daemonId: string;
  installationId: string;
  notificationKey: string;
  language: string;
  expiresAt: number;
  request?: HostDeliveryRequest;
}

export interface ShareIssuance {
  daemonId: string;
  issue: PaneShareCreateRequest;
  seed: CryptoKey;
  expiresAt: number;
  receipt?: PaneShareCreated;
  delivery?: HostDeliveryRequest;
}

let opening: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  if (!opening) {
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DEVICE_KEY_DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch((error: unknown) => {
      opening = undefined;
      throw error;
    });
  }
  return opening;
}

async function read<T>(key: string): Promise<T | undefined> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName).objectStore(storeName).get(key);
    request.onsuccess = () => resolve(request.result as T | undefined);
    request.onerror = () => reject(request.error);
  });
}

type KeyMutation =
  | { token: StorageCheckpoint; action: (store: IDBObjectStore) => void }
  | { loggedOutDevice: string };

async function changeKeys(change: KeyMutation): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(storeName, "readwrite");
    transaction.oncomplete = () => resolve();
    let conflict = false;
    transaction.onabort = () => reject(conflict ? new DeviceStorageChanged() : transaction.error);
    const store = transaction.objectStore(storeName);
    const revision = store.get(revisionKey);
    const device = store.get(currentDevice);
    device.onsuccess = () => {
      const active = device.result ?? null;
      if ("token" in change) {
        if (revision.result !== change.token.revision || active !== change.token.device) {
          conflict = true;
          transaction.abort();
          return;
        }
        change.action(store);
      } else {
        store.delete(scopeRange(change.loggedOutDevice));
        if (active === change.loggedOutDevice) store.delete(currentDevice);
      }
      store.put((revision.result ?? 0) + 1, revisionKey);
    };
  });
}

async function write(
  token: StorageCheckpoint,
  action: (store: IDBObjectStore) => void,
): Promise<StorageCheckpoint> {
  await changeKeys({ token, action });
  return storage.checkpoint();
}

function pendingLogoutCleanup(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(LOGOUT_KEY_CLEANUP) ?? "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

async function clearLoggedOutDevice(deviceId: string): Promise<void> {
  let remaining: string[];
  try {
    remaining = pendingLogoutCleanup().filter((id) => id !== deviceId);
    localStorage.setItem(LOGOUT_KEY_CLEANUP, JSON.stringify([...remaining, deviceId]));
  } finally {
    // The Server already deleted this device. Invalidate late writes and only clear its scope.
    await changeKeys({ loggedOutDevice: deviceId });
  }
  if (remaining.length) localStorage.setItem(LOGOUT_KEY_CLEANUP, JSON.stringify(remaining));
  else localStorage.removeItem(LOGOUT_KEY_CLEANUP);
}

async function list<T>(prefix: string): Promise<T[]> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const store = db.transaction(storeName).objectStore(storeName);
    const request = store.getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Anonymous redemption has a namespace until the Server confirms its device ID. */
type DeviceScope = string | null;

function devicePrefix(deviceId: DeviceScope) {
  return deviceId === null ? "unregistered/" : `device/${encodeURIComponent(deviceId)}/`;
}

function scopeRange(deviceId: DeviceScope) {
  const prefix = devicePrefix(deviceId);
  return IDBKeyRange.bound(prefix, `${prefix}\uffff`);
}

const currentDevice = "current-device";
const revisionKey = "revision";
declare const revisionToken: unique symbol;
export type StorageCheckpoint = {
  readonly device: DeviceScope;
  readonly revision: number | undefined;
  readonly [revisionToken]: true;
};

/** This tab's registered device is no longer the one the work started with. */
export class DeviceChanged extends Error {
  constructor() {
    super(text("requests.deviceChanged"));
  }
}

export class DeviceStorageChanged extends Error {
  constructor() {
    super(text("keys.storageChanged"));
  }
}

async function requireCurrent(token: StorageCheckpoint) {
  const current = await storage.checkpoint();
  if (current.device !== token.device || current.revision !== token.revision)
    throw new DeviceStorageChanged();
}

function deviceToken(token: StorageCheckpoint, device: DeviceScope): StorageCheckpoint {
  if (token.device !== device) throw new DeviceStorageChanged();
  return token;
}

const storage = {
  draftEnvelope: (id: string) => read<string>(`${devicePrefix(id)}personal-drafts`),
  putDraftEnvelope: (token: StorageCheckpoint, id: string, value: string) =>
    write(deviceToken(token, id), (store) =>
      store.put(value, `${devicePrefix(id)}personal-drafts`),
    ),
  currentDeviceId: () => read<string>(currentDevice),
  device: (deviceId: string) => read<DeviceKeys>(`${devicePrefix(deviceId)}keys`),
  host: (deviceId: string, hostId: string) =>
    read<HostKeys>(`${devicePrefix(deviceId)}host/${hostId}`),
  pending: (deviceId: string, hostId: string) =>
    read<PendingPair>(`${devicePrefix(deviceId)}pending/${hostId}`),
  removePending: async (
    token: StorageCheckpoint,
    deviceId: string,
    hostId: string,
    expected: string,
  ) => {
    await requireCurrent(token);
    if ((await storage.pending(deviceId, hostId))?.hello.intentId === expected)
      await write(deviceToken(token, deviceId), (store) =>
        store.delete(`${devicePrefix(deviceId)}pending/${hostId}`),
      );
  },
  pendingPairs: (deviceId: string) => list<PendingPair>(`${devicePrefix(deviceId)}pending/`),
  redemption: (deviceId: DeviceScope) =>
    typeof indexedDB === "undefined"
      ? Promise.resolve(undefined)
      : read<RedeemIntent>(`${devicePrefix(deviceId)}redemption`),
  putRedemption: (token: StorageCheckpoint, deviceId: DeviceScope, intent: RedeemIntent) =>
    write(deviceToken(token, deviceId), (store) =>
      store.put(intent, `${devicePrefix(deviceId)}redemption`),
    ),
  reserveRedemption: async (
    token: StorageCheckpoint,
    deviceId: DeviceScope,
    candidate: RedeemIntent,
  ) => {
    await requireCurrent(token);
    const existing = await storage.redemption(deviceId);
    if (existing) return { value: existing, token };
    const current = (await storage.currentDeviceId()) ?? null;
    if (current !== deviceId) throw new DeviceChanged();
    return { value: candidate, token: await storage.putRedemption(token, deviceId, candidate) };
  },
  removeRedemption: async (token: StorageCheckpoint, deviceId: DeviceScope, intentId: string) => {
    await requireCurrent(token);
    if ((await storage.redemption(deviceId))?.request.intentId === intentId)
      await write(deviceToken(token, deviceId), (store) =>
        store.delete(`${devicePrefix(deviceId)}redemption`),
      );
  },
  shareIssuance: (deviceId: string, paneId: string) =>
    read<ShareIssuance>(`${devicePrefix(deviceId)}share/${paneId}`),
  putShareIssuance: async (
    token: StorageCheckpoint,
    deviceId: string,
    paneId: string,
    work: ShareIssuance,
  ) => {
    if ((await storage.shareIssuance(deviceId, paneId))?.issue.intentId !== work.issue.intentId)
      throw new Error(text("keys.shareRequestChanged"));
    return write(deviceToken(token, deviceId), (store) =>
      store.put(work, `${devicePrefix(deviceId)}share/${paneId}`),
    );
  },
  reserveShareIssuance: async (
    token: StorageCheckpoint,
    deviceId: string,
    paneId: string,
    candidate: ShareIssuance,
  ) => {
    await requireCurrent(token);
    if ((await storage.currentDeviceId()) !== deviceId) throw new DeviceChanged();
    const prior = await storage.shareIssuance(deviceId, paneId);
    if (
      prior &&
      prior.expiresAt > Date.now() &&
      prior.daemonId === candidate.daemonId &&
      prior.issue.mode === candidate.issue.mode &&
      prior.issue.lifetime === candidate.issue.lifetime
    )
      return { work: prior, token };
    const next = await write(token, (store) =>
      store.put(candidate, `${devicePrefix(deviceId)}share/${paneId}`),
    );
    return { work: candidate, superseded: prior, token: next };
  },
  removeShareIssuance: async (
    token: StorageCheckpoint,
    deviceId: string,
    paneId: string,
    intentId: string,
  ) => {
    await requireCurrent(token);
    if ((await storage.shareIssuance(deviceId, paneId))?.issue.intentId === intentId)
      await write(deviceToken(token, deviceId), (store) =>
        store.delete(`${devicePrefix(deviceId)}share/${paneId}`),
      );
  },
  notificationInstallations: (deviceId: string) =>
    list<NotificationInstallation>(`${devicePrefix(deviceId)}installation/`),
  putNotificationInstallation: (
    token: StorageCheckpoint,
    deviceId: string,
    installation: NotificationInstallation,
  ) =>
    write(deviceToken(token, deviceId), (store) =>
      store.put(
        installation,
        `${devicePrefix(deviceId)}installation/${installation.installationId}`,
      ),
    ),
  completeNotificationKeyDelivery: (
    token: StorageCheckpoint,
    deviceId: string,
    unit: NotificationKeyDelivery,
    installation: NotificationInstallation,
  ) =>
    write(deviceToken(token, deviceId), (store) => {
      const prefix = devicePrefix(deviceId);
      store.put(installation, `${prefix}installation/${installation.installationId}`);
      store.delete(`${prefix}notification/${unit.daemonId}/${unit.installationId}`);
    }),
  removeNotificationInstallation: (
    token: StorageCheckpoint,
    deviceId: string,
    installationId: string,
  ) =>
    write(deviceToken(token, deviceId), (store) =>
      store.delete(`${devicePrefix(deviceId)}installation/${installationId}`),
    ),
  notificationKeyDeliveries: (deviceId: string) =>
    list<NotificationKeyDelivery>(`${devicePrefix(deviceId)}notification/`),
  notificationKeyDelivery: (deviceId: string, daemonId: string, installationId: string) =>
    read<NotificationKeyDelivery>(
      `${devicePrefix(deviceId)}notification/${daemonId}/${installationId}`,
    ),
  putNotificationKeyDelivery: (
    token: StorageCheckpoint,
    deviceId: string,
    delivery: NotificationKeyDelivery,
  ) =>
    write(deviceToken(token, deviceId), (store) =>
      store.put(
        delivery,
        `${devicePrefix(deviceId)}notification/${delivery.daemonId}/${delivery.installationId}`,
      ),
    ),
  removeNotificationKeyDelivery: (
    token: StorageCheckpoint,
    deviceId: string,
    delivery: NotificationKeyDelivery,
  ) =>
    write(deviceToken(token, deviceId), (store) =>
      store.delete(
        `${devicePrefix(deviceId)}notification/${delivery.daemonId}/${delivery.installationId}`,
      ),
    ),
  pendingRings: (deviceId: string) => list<PendingRing>(`${devicePrefix(deviceId)}ring/`),
  pendingHostInvitations: (deviceId: string) =>
    list<PendingHostInvitation>(`${devicePrefix(deviceId)}invite/`),
  reserveHostInvitation: async (token: StorageCheckpoint, candidate: PendingHostInvitation) => {
    await requireCurrent(token);
    if ((await storage.currentDeviceId()) !== candidate.deviceId) throw new DeviceChanged();
    const prior = (await storage.pendingHostInvitations(candidate.deviceId)).find(
      (entry) => entry.daemonId === candidate.daemonId,
    );
    if (prior) return { value: prior, token };
    const key = `${devicePrefix(candidate.deviceId)}invite/${candidate.issue.intentId}`;
    return { value: candidate, token: await write(token, (store) => store.put(candidate, key)) };
  },
  putHostInvitation: async (token: StorageCheckpoint, delivery: PendingHostInvitation) => {
    const key = `${devicePrefix(delivery.deviceId)}invite/${delivery.issue.intentId}`;
    const previous = await read<PendingHostInvitation>(key);
    if (!previous || (await storage.currentDeviceId()) !== delivery.deviceId)
      throw new Error(text("keys.hostInvitationElsewhere"));
    return write(deviceToken(token, delivery.deviceId), (store) =>
      store.put(
        {
          ...delivery,
          receipt: previous.receipt ?? delivery.receipt,
          delivered: previous.delivered || delivery.delivered,
        },
        key,
      ),
    );
  },
  removeHostInvitation: (token: StorageCheckpoint, deviceId: string, id: string) =>
    write(deviceToken(token, deviceId), (store) =>
      store.delete(`${devicePrefix(deviceId)}invite/${id}`),
    ),
  putRing: async (token: StorageCheckpoint, ring: PendingRing) => {
    const current = await storage.ring(ring.deviceId, ring.id);
    if (
      !current ||
      current.revision !== ring.revision ||
      (await storage.currentDeviceId()) !== ring.deviceId
    )
      throw new Error(text("keys.deviceInvitationElsewhere"));
    const revision = crypto.randomUUID();
    const next = await write(deviceToken(token, ring.deviceId), (store) =>
      store.put({ ...ring, revision }, `${devicePrefix(ring.deviceId)}ring/${ring.id}`),
    );
    ring.revision = revision;
    return next;
  },
  finishRingHost: async (token: StorageCheckpoint, ring: PendingRing, host: RingHostWork) => {
    const current = await storage.ring(ring.deviceId, ring.id);
    if (
      !current ||
      current.revision !== ring.revision ||
      (await storage.currentDeviceId()) !== ring.deviceId
    )
      throw new Error(text("keys.deviceInvitationElsewhere"));
    const pin = await storage.host(ring.deviceId, host.daemonId);
    if (pin && pin.identityKey !== host.keys.identityKey) throw new DeviceStorageChanged();
    const revision = crypto.randomUUID();
    const next = await write(deviceToken(token, ring.deviceId), (store) => {
      const prefix = devicePrefix(ring.deviceId);
      store.put(
        {
          identityKey: host.keys.identityKey,
          keys: { ...host.keys.keys, ...pin?.keys },
        } satisfies HostKeys,
        `${prefix}host/${host.daemonId}`,
      );
      if (ring.units?.length) store.put({ ...ring, revision }, `${prefix}ring/${ring.id}`);
      else store.delete(`${prefix}ring/${ring.id}`);
      if (host.gained)
        store.put(
          { daemonId: host.daemonId, except: ring.from ?? null } satisfies SiblingShare,
          `${prefix}sibling-share/${host.daemonId}`,
        );
    });
    ring.revision = revision;
    return next;
  },
  ring: (deviceId: string, id: string) => read<PendingRing>(`${devicePrefix(deviceId)}ring/${id}`),
  /** Keeps a sibling's delivery as a ring to finish, unless it is already kept. */
  reserveRing: async (token: StorageCheckpoint, ring: PendingRing) => {
    await requireCurrent(token);
    if ((await storage.currentDeviceId()) !== ring.deviceId) throw new DeviceChanged();
    if (await storage.ring(ring.deviceId, ring.id)) return token;
    return write(token, (store) =>
      store.put(ring, `${devicePrefix(ring.deviceId)}ring/${ring.id}`),
    );
  },
  siblings: (deviceId: string) => list<Sibling>(`${devicePrefix(deviceId)}sibling/`),
  sibling: (deviceId: string, siblingId: string) =>
    read<Sibling>(`${devicePrefix(deviceId)}sibling/${siblingId}`),
  siblingLinks: (deviceId: string) => list<SiblingLink>(`${devicePrefix(deviceId)}sibling-link/`),
  putSiblingLink: (token: StorageCheckpoint, deviceId: string, link: SiblingLink) =>
    write(deviceToken(token, deviceId), (store) =>
      store.put(link, `${devicePrefix(deviceId)}sibling-link/${link.link}`),
    ),
  /** Records a sibling, with the message to send it, and forgets the link that confirmed it. */
  recordSibling: (
    token: StorageCheckpoint,
    deviceId: string,
    sibling: Sibling,
    link?: string,
    send?: DeviceMessageRequest,
  ) =>
    write(deviceToken(token, deviceId), (store) => {
      const prefix = devicePrefix(deviceId);
      store.put(sibling, `${prefix}sibling/${sibling.deviceId}`);
      if (link) store.delete(`${prefix}sibling-link/${link}`);
      if (send) store.put(send, `${prefix}sibling-send/${send.id}`);
    }),
  removeSiblingLink: (token: StorageCheckpoint, deviceId: string, link: string) =>
    write(deviceToken(token, deviceId), (store) =>
      store.delete(`${devicePrefix(deviceId)}sibling-link/${link}`),
    ),
  siblingShares: (deviceId: string) =>
    list<SiblingShare>(`${devicePrefix(deviceId)}sibling-share/`),
  /** Replaces a gained Host's mark with the deliveries that pass it on. */
  queueSiblingSends: (
    token: StorageCheckpoint,
    deviceId: string,
    daemonId: string,
    sends: DeviceMessageRequest[],
  ) =>
    write(deviceToken(token, deviceId), (store) => {
      const prefix = devicePrefix(deviceId);
      for (const send of sends) store.put(send, `${prefix}sibling-send/${send.id}`);
      store.delete(`${prefix}sibling-share/${daemonId}`);
    }),
  siblingSends: (deviceId: string) =>
    list<DeviceMessageRequest>(`${devicePrefix(deviceId)}sibling-send/`),
  /** Ends a sent message, and with `forget` the sibling that is no longer one of the person's
   * remembered devices. */
  finishSiblingSend: (
    token: StorageCheckpoint,
    deviceId: string,
    send: DeviceMessageRequest,
    forget: boolean,
  ) =>
    write(deviceToken(token, deviceId), (store) => {
      const prefix = devicePrefix(deviceId);
      store.delete(`${prefix}sibling-send/${send.id}`);
      if (forget) store.delete(`${prefix}sibling/${send.to}`);
    }),
  removeRing: async (token: StorageCheckpoint, deviceId: string, id: string, revision?: string) => {
    await requireCurrent(token);
    const current = await storage.ring(deviceId, id);
    if (current && current.revision === revision)
      await write(deviceToken(token, deviceId), (store) =>
        store.delete(`${devicePrefix(deviceId)}ring/${id}`),
      );
  },
  saveRedeemedDevice: async (
    token: StorageCheckpoint,
    device: DeviceKeys,
    initiatingDevice: DeviceScope,
    pending: PendingPair | undefined,
    ring: PendingRing | undefined,
    intentId: string,
    joined?: boolean,
  ) => {
    await requireCurrent(token);
    const current = (await storage.currentDeviceId()) ?? null;
    const intent = await storage.redemption(initiatingDevice);
    if (intent?.request.intentId !== intentId || current !== initiatingDevice) {
      if (current === device.deviceId && !intent) return false;
      throw new DeviceChanged();
    }
    await write(token, (store) => {
      if (initiatingDevice !== device.deviceId) store.delete(scopeRange(initiatingDevice));
      const prefix = devicePrefix(device.deviceId);
      store.put(device.deviceId, currentDevice);
      store.put(device, `${prefix}keys`);
      if (pending) store.put(pending, `${prefix}pending/${pending.daemonId}`);
      if (ring) {
        if (joined) {
          store.delete(`${prefix}personal-drafts`);
          for (const area of ["sibling/", "sibling-link/", "sibling-send/", "sibling-share/"]) {
            const path = prefix + area;
            store.delete(IDBKeyRange.bound(path, `${path}\uffff`));
          }
        }
        store.put(ring, `${prefix}ring/${ring.id}`);
      }
      store.delete(`${prefix}redemption`);
    });
    return true;
  },
  completePair: async (
    token: StorageCheckpoint,
    deviceId: string,
    hostId: string,
    host: HostKeys,
    expected: string,
  ) => {
    await requireCurrent(token);
    if ((await storage.currentDeviceId()) !== deviceId) throw new DeviceChanged();
    const pending = await storage.pending(deviceId, hostId);
    if (!pending) return;
    if (pending.hello.intentId !== expected)
      throw new Error(text("keys.hostRegistrationElsewhere"));
    await write(deviceToken(token, deviceId), (store) => {
      const prefix = devicePrefix(deviceId);
      store.put(host, `${prefix}host/${hostId}`);
      store.delete(`${prefix}pending/${hostId}`);
      store.put(
        { daemonId: hostId, except: null } satisfies SiblingShare,
        `${prefix}sibling-share/${hostId}`,
      );
    });
  },
  putDevice: (token: StorageCheckpoint, device: DeviceKeys) =>
    write(token, (store) => {
      store.put(device.deviceId, currentDevice);
      store.put(device, `${devicePrefix(device.deviceId)}keys`);
    }),
  putHost: (token: StorageCheckpoint, deviceId: string, hostId: string, host: HostKeys) =>
    write(deviceToken(token, deviceId), (store) =>
      store.put(host, `${devicePrefix(deviceId)}host/${hostId}`),
    ),
  approvals: (deviceId: string) => list<PendingApproval>(`${devicePrefix(deviceId)}approval/`),
  /** Keeps an approval before it is sent, or returns the one already kept for the same link. */
  reserveApproval: async (token: StorageCheckpoint, candidate: PendingApproval) => {
    await requireCurrent(token);
    if ((await storage.currentDeviceId()) !== candidate.deviceId) throw new DeviceChanged();
    const key = `${devicePrefix(candidate.deviceId)}approval/${candidate.code}`;
    const prior = await read<PendingApproval>(key);
    if (prior) return prior;
    await write(token, (store) => store.put(candidate, key));
    return candidate;
  },
  removeApproval: (token: StorageCheckpoint, deviceId: string, code: string) =>
    write(deviceToken(token, deviceId), (store) =>
      store.delete(`${devicePrefix(deviceId)}approval/${code}`),
    ),
  /** Replaces an answered approval with its pairing's hello, keeping a hello already kept for the
   * same pairing, which may have been sent already. */
  completeApproval: async (token: StorageCheckpoint, code: string, pair: PendingPair) => {
    await requireCurrent(token);
    const deviceId = pair.hello.deviceId;
    if ((await storage.currentDeviceId()) !== deviceId) throw new DeviceChanged();
    const prior = await storage.pending(deviceId, pair.daemonId);
    return write(token, (store) => {
      const prefix = devicePrefix(deviceId);
      if (prior?.hello.inviteId !== pair.hello.inviteId)
        store.put(pair, `${prefix}pending/${pair.daemonId}`);
      store.delete(`${prefix}approval/${code}`);
    });
  },
  putPending: async (token: StorageCheckpoint, pair: PendingPair, expected: string) => {
    const deviceId = pair.hello.deviceId;
    const current = await storage.pending(deviceId, pair.daemonId);
    if (current?.hello.intentId !== expected || (await storage.currentDeviceId()) !== deviceId)
      throw new Error(text("keys.hostRegistrationElsewhere"));
    return write(deviceToken(token, deviceId), (store) =>
      store.put(pair, `${devicePrefix(deviceId)}pending/${pair.daemonId}`),
    );
  },
  assertCheckpoint: requireCurrent,
  checkpoint: async () =>
    ({
      device: (await storage.currentDeviceId()) ?? null,
      revision: await read<number>(revisionKey),
    }) as StorageCheckpoint,
  clearAfterObservation: async (token: StorageCheckpoint) => {
    const current = await storage.checkpoint();
    if (current.device !== token.device || current.revision !== token.revision) return false;
    if (!(await storage.redemption(current.device))) await storage.clear(token, current.device);
    return true;
  },
  relayHost: async (deviceId: string, hostId: string) => {
    if ((await storage.currentDeviceId()) !== deviceId) throw new DeviceChanged();
    return storage.host(deviceId, hostId);
  },
  clearLoggedOutDevice,
  retryLogoutCleanup: async () => {
    for (const device of pendingLogoutCleanup()) {
      await clearLoggedOutDevice(device);
    }
  },
  clear: (token: StorageCheckpoint, deviceId: DeviceScope) =>
    write(token, (store) => {
      store.delete(scopeRange(deviceId));
      if (deviceId === null) return;
      const active = store.get(currentDevice);
      active.onsuccess = () => {
        if (active.result === deviceId) store.delete(currentDevice);
      };
    }),
};

/** The lock only invokes methods implemented in this module, over IndexedDB.
 * Registration and Host requests cannot provide work to run under it.
 */
function locked<T extends Record<string, (...args: never[]) => Promise<unknown>>>(
  operations: T,
): T {
  return Object.fromEntries(
    Object.entries(operations).map(([name, operation]) => [
      name,
      (...args: never[]) => navigator.locks.request(DEVICE_KEY_DATABASE, () => operation(...args)),
    ]),
  ) as T;
}
export const keyStore = locked(storage);
