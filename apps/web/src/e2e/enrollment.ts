import { DRAFT_OWNER } from "@stoa/agent-core/draft-owner";
import { signal } from "@stoa/view";
import { ApiConnectionError, ApiError, api } from "../api";
import { clearUserStorage } from "../browser-storage";
import type {
  AccessDevice,
  AccessInvite,
  AccessInviteKind,
  AccessRedeemResult,
  AuthStatus,
  DeviceMessage,
  DeviceMessageRequest,
  HostKeyGeneration,
  HostKeyView,
  PairAccept,
  RedeemedPairing,
} from "../generated/v3-http-api.schema";
import { language, text } from "../i18n/text";
import { clearMutationOutbox } from "../mutation-outbox";
import { recordTelemetry } from "../telemetry";
import { type Bytes, base64url, exactLength, fromBase64url } from "./bytes";
import { deriveBytes, importRootKey, label, randomSalt, sha256 } from "./crypto";
import { DraftKeyLost, draftKeys, draftSecret, PairRequired, storeDraftSecret } from "./draft-key";
import { envelopeInfo, generateDeviceKey, openEnvelope, sealEnvelope } from "./hpke";
import {
  confirmKey,
  generationStatement,
  importIdentity,
  macDevice,
  openRing,
  redeemProof,
  ringKey,
  sealRing,
  verifyGeneration,
  verifyHost,
} from "./identity";
import { enrollmentWorkAvailable, hostKeysChanged } from "./key-events";
import {
  DeviceChanged,
  DeviceStorageChanged,
  type HostKeys,
  keyStore,
  type PendingApproval,
  type PendingHostInvitation,
  type PendingPair,
  type PendingRing,
  type RedeemIntent,
  type RingHostWork,
  type RingUnit,
  type StorageCheckpoint,
} from "./key-store";
import {
  sealSiblingRing,
  siblingKey,
  siblingLinkMac,
  siblingRing,
  verifySiblingLinkMac,
} from "./siblings";
import { commitment, sealValue } from "./values";

export const deviceKeyLostMessage = text("keys.deviceKeyLost");

export const enrollmentNotice = signal<string | null>(null);
export const redeemedElsewhereMessage = text("keys.redeemedElsewhere");

const pairingLifetime = 7 * 24 * 60 * 60 * 1000;
const invitationLifetime = 10 * 60 * 1000;

const pairingFailedMessage = text("keys.pairingFailed");
const ringFailedMessage = text("keys.ringFailed");
const inviteFailedMessage = text("keys.inviteFailed");

function reportEnrollmentFailure(message: string) {
  enrollmentNotice.set(message);
}

// Registration uses a full navigation after redeem, including when only part of a ring
// succeeded. Carry the notice across that navigation and consume it during startup.
const redirectedEnrollmentNotice = "stoa.enrollment-notice";

export function preserveEnrollmentNotice() {
  const message = enrollmentNotice.peek();
  if (message) sessionStorage.setItem(redirectedEnrollmentNotice, message);
}

export function restoreEnrollmentNotice() {
  const message = sessionStorage.getItem(redirectedEnrollmentNotice);
  if (message) {
    sessionStorage.removeItem(redirectedEnrollmentNotice);
    enrollmentNotice.set(message);
  }
}

export const keyMissingMessage = text("keys.keyMissing");
export const keyMissingHelp = text("keys.keyMissingHelp");
export const identityChangedMessage = text("keys.identityChanged");

const relayKeys = new Map<
  string,
  { deviceId: string; daemonId: string; generation: number; root: CryptoKey }
>();

function publishRelayKey(
  deviceId: string,
  daemonId: string,
  view: HostKeyView,
  saved: HostKeys | undefined,
) {
  const active = view.generations.find((generation) => generation.state === "active");
  const root = active && saved?.keys[active.g];
  if (view.rotationPending || !root || !active || saved?.identityKey !== view.identityKey) {
    relayKeys.delete(daemonId);
    return;
  }
  relayKeys.set(daemonId, { deviceId, daemonId, generation: active.g, root: root.key });
}

export function invalidateRelayHostKey(daemonId: string) {
  relayKeys.delete(daemonId);
}

export type HostKeyStatus =
  | "ready"
  | "checking"
  | "checkFailed"
  | "missing"
  | "keysMissing"
  | "identityChanged"
  | "rotating"
  | "pending";

type KeyGenerationStatement = Pick<
  HostKeyGeneration,
  "g" | "removalRevision" | "previousActive" | "commitment" | "signature"
>;

interface RingKey {
  g: number;
  key: string;
  statement: string;
  signature: string;
}
interface RingHost {
  daemonId: string;
  identityKey: string;
  keys: RingKey[];
}
/** The device that made an Add a device link, which the device opening it confirms as a sibling. */
interface RingSender {
  deviceId: string;
  encryptionKey: string;
  link: string;
}
interface Ring {
  drafts?: string;
  v: 1;
  hosts: RingHost[];
  from?: RingSender;
}

async function publicKey(pair: CryptoKeyPair): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
}

function hostKeyInfo(daemonId: string, statement: KeyGenerationStatement): Bytes {
  return generationStatement(
    daemonId,
    statement.g,
    BigInt(statement.removalRevision),
    statement.previousActive,
    fromBase64url(statement.commitment),
  );
}

async function importHostKey(
  daemonId: string,
  identity: CryptoKey,
  statement: KeyGenerationStatement,
  rootBytes: Bytes,
): Promise<CryptoKey> {
  if (
    !(await verifyGeneration(
      identity,
      hostKeyInfo(daemonId, statement),
      fromBase64url(statement.signature),
    ))
  ) {
    throw new Error(text("keys.generationSignature"));
  }
  const key = await importRootKey(rootBytes);
  if (base64url(await commitment(key, daemonId, statement.g)) !== statement.commitment) {
    throw new Error(text("keys.generationCommitment"));
  }
  return key;
}

async function openHostKey(
  daemonId: string,
  recipient: CryptoKeyPair,
  deviceId: string,
  identity: CryptoKey,
  statement: KeyGenerationStatement,
  envelope: string,
): Promise<{ root: Bytes; key: CryptoKey }> {
  const root = await openEnvelope(
    recipient,
    envelopeInfo(daemonId, statement.g, deviceId),
    fromBase64url(envelope),
  );
  return { root, key: await importHostKey(daemonId, identity, statement, root) };
}

/** A destructive decision consumes the exact local state read before its auth observation. */
export async function loadDeviceSession(): Promise<{ status: AuthStatus; keyLost: boolean }> {
  for (;;) {
    const checkpoint = await keyStore.checkpoint();
    const status = await api.authStatus();
    const device = status.device;
    if (device) {
      if (checkpoint.device !== device.id) {
        const pending = await keyStore.redemption(checkpoint.device);
        if (pending) {
          await resumeRedemption(checkpoint, checkpoint.device, pending);
          continue;
        }
      }
      try {
        if (await ensureDeviceKey(checkpoint, device)) return { status, keyLost: false };
      } catch (error) {
        if (error instanceof DeviceStorageChanged) continue;
        throw error;
      }
      return { status: { authenticated: false }, keyLost: true };
    }
    if (await keyStore.clearAfterObservation(checkpoint)) return { status, keyLost: false };
  }
}

async function ensureDeviceKey(token: StorageCheckpoint, device: AccessDevice): Promise<boolean> {
  const saved = await keyStore.device(device.id);
  if (saved && (await publicKey(saved.pair)) === device.encryptionKey) return true;
  if ((await api.authStatus()).device?.id !== device.id) return false;
  await api.forgetDeviceSession(device.id);
  clearMutationOutbox();
  await keyStore.clear(token, device.id);
  return false;
}

export async function signOutDevice(
  expectedDevice: string,
  beforeLogout: () => Promise<void>,
  onSignedOut: (status: AuthStatus) => void,
): Promise<boolean> {
  const current = await api.authStatus();
  if (current.device?.id !== expectedDevice) return false;
  await beforeLogout();
  if ((await api.authStatus()).device?.id !== expectedDevice) return false;
  let status: AuthStatus;
  try {
    status = await api.logout(expectedDevice);
  } catch (error) {
    if (isDeviceChanged(error)) return false;
    throw error;
  }
  onSignedOut(status);
  try {
    await keyStore.clearLoggedOutDevice(expectedDevice);
  } catch {
    // The startup retry will complete a pending deletion.
  }
  await clearUserStorage();
  enrollmentNotice.set(null);
  relayKeys.clear();
  return true;
}

async function enrollmentDevice(expected: string | null) {
  const { device } = await api.authStatus();
  if ((device?.id ?? null) !== expected) throw new DeviceChanged();
  return device;
}

export async function syncHostKeys(daemonId: string, device: AccessDevice): Promise<HostKeyStatus> {
  for (;;) {
    try {
      await enrollmentDevice(device.id);
      const state = await syncHostKeyView(daemonId, device);
      if (state !== "ready") invalidateRelayHostKey(daemonId);
      return state;
    } catch (error) {
      if (error instanceof DeviceStorageChanged) continue;
      if (error instanceof DeviceChanged || isDeviceChanged(error))
        invalidateRelayHostKey(daemonId);
      throw error;
    }
  }
}

async function syncHostKeyView(daemonId: string, device: AccessDevice): Promise<HostKeyStatus> {
  const token = await keyStore.checkpoint();
  if (token.device !== device.id) throw new DeviceChanged();
  const [view, pin] = await Promise.all([
    api.hostKeyView(daemonId),
    keyStore.host(device.id, daemonId),
  ]);
  if (view.keysMissing) return "keysMissing";
  const pending = await keyStore.pending(device.id, daemonId);
  if (pending) return "pending";
  if (pin && view.identityKey !== pin.identityKey) return "identityChanged";
  const saved = await keyStore.device(device.id);
  if (!saved || !pin) return "missing";
  const identity = await importIdentity(fromBase64url(pin.identityKey));
  const updated: HostKeys = { identityKey: pin.identityKey, keys: { ...pin.keys } };
  for (const generation of view.generations) {
    if (generation.state !== "active" && generation.state !== "retiring") {
      delete updated.keys[generation.g];
    } else if (
      generation.envelope &&
      generation.envelopeSource &&
      updated.keys[generation.g]?.commitment !== generation.commitment
    ) {
      const { key } = await openHostKey(
        daemonId,
        saved.pair,
        device.id,
        identity,
        generation,
        generation.envelope,
      );
      updated.keys[generation.g] = { key, commitment: generation.commitment };
    }
  }
  const unchanged =
    Object.keys(pin.keys).length === Object.keys(updated.keys).length &&
    Object.entries(updated.keys).every(
      ([g, key]) => pin.keys[Number(g)]?.commitment === key.commitment,
    );
  if (unchanged) await keyStore.assertCheckpoint(token);
  else await keyStore.putHost(token, device.id, daemonId, updated);
  publishRelayKey(device.id, daemonId, view, updated);
  const active = view.generations.find((generation) => generation.state === "active");
  if (!active || !updated.keys[active.g]) return "missing";
  return view.rotationPending ? "rotating" : "ready";
}

export async function activeRoot(
  deviceId: string,
  daemonId: string,
): Promise<{ g: number; key: CryptoKey }> {
  const [view, keys] = await Promise.all([
    api.hostKeyView(daemonId),
    keyStore.host(deviceId, daemonId),
  ]);
  if (view.rotationPending) throw new Error(text("keys.rotating"));
  if (keys && keys.identityKey !== view.identityKey) throw new Error(identityChangedMessage);
  const active = view.generations.find((generation) => generation.state === "active");
  const root = active && keys?.keys[active.g];
  if (!active || !root) throw new Error(keyMissingMessage);
  return { g: active.g, key: root.key };
}

export async function loadRelayHostKey(daemonId: string) {
  const currentDeviceId = await keyStore.currentDeviceId();
  const cached = relayKeys.get(daemonId);
  if (cached && cached.deviceId === currentDeviceId) return cached;
  const { device } = await api.authStatus();
  if (!device || currentDeviceId !== device.id) throw new Error(deviceKeyLostMessage);
  const { g, key } = await activeRoot(device.id, daemonId);
  const next = { deviceId: device.id, daemonId, generation: g, root: key };
  relayKeys.set(daemonId, next);
  return next;
}

/** A Host's identity and verified `active` and `retiring` keys, as a ring carries them. */
async function ringHostOf(
  current: AccessDevice,
  device: { deviceId: string; pair: CryptoKeyPair },
  daemonId: string,
): Promise<RingHost> {
  await syncHostKeyView(daemonId, current);
  const [pin, view] = await Promise.all([
    keyStore.host(current.id, daemonId),
    api.hostKeyView(daemonId),
  ]);
  if (!pin || pin.identityKey !== view.identityKey) throw new Error(keyMissingMessage);
  const identity = await importIdentity(fromBase64url(pin.identityKey));
  const keys: RingKey[] = [];
  for (const generation of view.generations) {
    if ((generation.state !== "active" && generation.state !== "retiring") || !generation.envelope)
      continue;
    const { root } = await openHostKey(
      daemonId,
      device.pair,
      device.deviceId,
      identity,
      generation,
      generation.envelope,
    );
    keys.push({
      g: generation.g,
      key: base64url(root),
      statement: base64url(hostKeyInfo(daemonId, generation)),
      signature: generation.signature,
    });
  }
  if (!keys.length) throw new Error(keyMissingMessage);
  return { daemonId, identityKey: pin.identityKey, keys };
}

async function buildRing(
  current: AccessDevice,
  daemonIds: Iterable<string>,
): Promise<{ ring: Ring; skippedHostIds: string[] }> {
  const device = await keyStore.device(current.id);
  if (!device) throw new Error(deviceKeyLostMessage);
  const hosts: RingHost[] = [];
  const skippedHostIds: string[] = [];
  for (const daemonId of daemonIds) {
    try {
      hosts.push(await ringHostOf(current, device, daemonId));
    } catch {
      skippedHostIds.push(daemonId);
    }
  }
  // Finish any pending rotation before issuing a device invitation.
  const active = await draftKeys(current.id).catch((error: unknown) => {
    if (error instanceof PairRequired || error instanceof DraftKeyLost) return undefined;
    throw error;
  });
  const drafts = active ? await draftSecret(current.id) : undefined;
  if (active && (!drafts || base64url(await sha256(drafts)) !== active.commitment))
    throw new DeviceStorageChanged();
  return {
    ring: { v: 1, hosts, ...(drafts ? { drafts: base64url(drafts) } : {}) },
    skippedHostIds,
  };
}

export async function createKeyInvitation(
  deviceId: string,
  kind: AccessInviteKind,
  daemonIds: string[],
): Promise<AccessInvite & { skippedHostIds: string[]; presented?: () => Promise<void> }> {
  const device = await enrollmentDevice(deviceId);
  if (!device) throw new Error(deviceKeyLostMessage);
  return issueKeyInvitation(device, kind, daemonIds);
}

async function issueKeyInvitation(
  device: AccessDevice,
  kind: AccessInviteKind,
  daemonIds: string[],
) {
  if (kind === "daemon") {
    const daemonId = daemonIds[0];
    if (!daemonId) throw new Error(text("keys.chooseHost"));
    let token = await keyStore.checkpoint();
    const saved = await keyStore.device(device.id);
    if (!saved) throw new Error(deviceKeyLostMessage);
    const previous = (await keyStore.pendingHostInvitations(device.id)).find(
      (entry) => entry.daemonId === daemonId,
    );
    if (previous) {
      try {
        return await showHostInvitation(token, previous);
      } catch (error) {
        if (!isPermanentRegistrationFailure(error)) throw error;
        token = await keyStore.checkpoint();
      }
    }
    const active = await activeRoot(device.id, daemonId);
    const seed = await importRootKey(crypto.getRandomValues(new Uint8Array(32)));
    const secret = await importRootKey(await hostInvitationSecret(seed));
    const verifier = base64url(await sha256(await redeemProof(secret)));
    const inviteId = crypto.randomUUID();
    const confirmation = await deriveBytes(secret, new Uint8Array(), label("pair/confirm"));
    const sealed = await sealValue(active.key, daemonId, active.g, "rpc.inviteKey", {
      inviteId,
      confirmKey: base64url(confirmation),
    });
    const intent: PendingHostInvitation = {
      daemonId,
      deviceId: saved.deviceId,
      expiresAt: Date.now() + invitationLifetime,
      issue: {
        kind,
        daemonId,
        verifier,
        intentId: inviteId,
        issueToken: base64url(crypto.getRandomValues(new Uint8Array(32))),
      },
      seed,
      request: { intentId: crypto.randomUUID(), sealed },
      delivered: false,
    };
    const reserved = await keyStore.reserveHostInvitation(token, intent);
    return showHostInvitation(reserved.token, reserved.value);
  }

  const rawSecret = crypto.getRandomValues(new Uint8Array(32));
  const secret = await importRootKey(rawSecret);
  const verifier = base64url(await sha256(await redeemProof(secret)));
  const { ring, skippedHostIds } = await buildRing(device, daemonIds);
  // The device that opens the link confirms this one as a sibling with the link's secret.
  const link = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const own = await keyStore.device(device.id);
  if (!own) throw new Error(deviceKeyLostMessage);
  ring.from = { deviceId: device.id, encryptionKey: await publicKey(own.pair), link };
  await keyStore.putSiblingLink(await keyStore.checkpoint(), device.id, {
    link,
    siblingKey: await siblingKey(secret),
    expiresAt: Date.now() + pairingLifetime,
  });
  const sealed = await sealRing(await ringKey(secret), ring);
  const result = await api.storeAccessInvite(
    {
      kind,
      verifier,
      ring: base64url(sealed),
      ringHostIds: ring.hosts.map(({ daemonId }) => daemonId),
    },
    device.id,
  );
  return invitationLink(result, rawSecret, skippedHostIds);
}

function hostInvitationSecret(seed: CryptoKey): Promise<Bytes> {
  return deriveBytes(seed, new Uint8Array(), label("pair/invite-secret"));
}

function invitationLink(result: AccessInvite, secret: Bytes, skippedHostIds: string[]) {
  const url = new URL(result.url);
  url.hash = base64url(secret);
  return { ...result, url: url.toString(), skippedHostIds };
}

/** What an invitation link does and from whom, as its Server says before it is used. The
 * preview sends the verifier, never the proof that redeems. */
export async function previewKeyInvitation(code: string, secretBytes: Bytes) {
  const secret = await importRootKey(exactLength(secretBytes, 32));
  return api.previewInvite(code, base64url(await sha256(await redeemProof(secret))));
}

/** Whether this device kept a redemption of `code` to retry. Once one was sent it may have
 * committed, with the new device's key held only in that record, so it is finished, never
 * cancelled. */
export async function keyInvitationAttempted(expectedDevice: string | null, code: string) {
  return (await keyStore.redemption(expectedDevice))?.request.code === code;
}

export async function redeemKeyInvitation(
  expectedDevice: string | null,
  code: string,
  secretBytes: Bytes,
  deviceName: string,
  remember: boolean,
  personName?: string,
): Promise<{ result: AccessRedeemResult; pending: boolean }> {
  const secret = await importRootKey(exactLength(secretBytes, 32));
  await enrollmentDevice(expectedDevice);
  const proof = base64url(await redeemProof(secret));
  let token = await keyStore.checkpoint();
  const previous = await keyStore.redemption(expectedDevice);
  if (previous) {
    if (previous.request.code === code && previous.request.redeemProof === proof) {
      return redeemAndSave(token, expectedDevice, previous);
    }
    await resumeRedemption(token, expectedDevice, previous);
    token = await keyStore.checkpoint();
    await enrollmentDevice(expectedDevice);
  }
  const saved = expectedDevice ? await keyStore.device(expectedDevice) : undefined;
  const pair = saved?.pair ?? (await generateDeviceKey());
  const intent: RedeemIntent = {
    expiresAt: Date.now() + pairingLifetime,
    pair,
    confirmKey: await confirmKey(secret),
    ringKey: await ringKey(secret),
    ...(remember ? { siblingKey: await siblingKey(secret) } : {}),
    request: {
      code,
      deviceName,
      remember,
      personName,
      encryptionKey: await publicKey(pair),
      intentId: base64url(crypto.getRandomValues(new Uint8Array(32))),
      redeemProof: proof,
    },
  };
  const { value: reserved, token: revision } = await keyStore.reserveRedemption(
    token,
    expectedDevice,
    intent,
  );
  if (reserved.request.code !== code || reserved.request.redeemProof !== proof)
    throw new Error(text("keys.otherInvitation"));
  return redeemAndSave(revision, expectedDevice, reserved);
}

export async function resumeKeyInvitation(): Promise<void> {
  await keyStore.retryLogoutCleanup();
  // Boot resumes the browser's committed local scope. The redeem itself may have
  // installed a new cookie before its local transaction finished.
  const token = await keyStore.checkpoint();
  const scope = token.device;
  const intent = await keyStore.redemption(scope);
  if (intent) await resumeRedemption(token, scope, intent);
}

function isDeviceChanged(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && error.code === "device_changed";
}

function isRejectedRedemption(error: unknown): boolean {
  return (
    isPermanentRegistrationFailure(error) ||
    (error instanceof ApiError && error.status === 409 && error.code !== "reload_required")
  );
}

async function resumeRedemption(
  token: StorageCheckpoint,
  scope: string | null,
  intent: RedeemIntent,
): Promise<void> {
  try {
    await redeemAndSave(token, scope, intent);
  } catch (error) {
    if (!isRejectedRedemption(error)) throw error;
  }
}

async function redeemAndSave(
  token: StorageCheckpoint,
  scope: string | null,
  intent: RedeemIntent,
): Promise<{ result: AccessRedeemResult; pending: boolean }> {
  let result: AccessRedeemResult;
  try {
    if (Date.now() >= intent.expiresAt)
      throw new InvalidRegistrationUnit(text("keys.invitationExpired"));
    result = await api.redeemAccess(intent.request, scope);
    if ((await api.authStatus()).device?.id !== result.deviceId) {
      throw new InvalidRegistrationUnit(redeemedElsewhereMessage);
    }
  } catch (error) {
    if (isRejectedRedemption(error)) {
      await keyStore.removeRedemption(token, scope, intent.request.intentId);
      if (
        error instanceof Error &&
        !(error instanceof ApiError && error.code === "person_name_required")
      )
        reportEnrollmentFailure(
          isDeviceChanged(error) || (error instanceof ApiError && error.status === 401)
            ? text("keys.sessionEnded")
            : error.message,
        );
    }
    throw error;
  }
  const { pair } = intent;
  const { deviceId } = result;
  const pending =
    result.pairing &&
    (await preparePairing(
      result.pairing,
      intent.request.code,
      deviceId,
      pair,
      await publicKey(pair),
      intent.confirmKey,
    ));
  const ring = result.ring
    ? {
        expiresAt: intent.expiresAt,
        id: intent.request.intentId,
        deviceId,
        daemonIds: result.daemonIds,
        sealed: result.ring,
        ringKey: intent.ringKey,
        ...(intent.siblingKey ? { siblingKey: intent.siblingKey } : {}),
      }
    : undefined;
  if (result.joined) {
    localStorage.setItem(DRAFT_OWNER, crypto.randomUUID());
    clearMutationOutbox();
    await clearUserStorage();
    relayKeys.clear();
  }
  const saved = await keyStore.saveRedeemedDevice(
    token,
    { deviceId, pair },
    scope,
    pending ?? undefined,
    ring,
    intent.request.intentId,
    result.joined,
  );
  if (!saved)
    return { result, pending: !!(pending && (await keyStore.pending(deviceId, pending.daemonId))) };
  if (ring) {
    try {
      await finishRing(await keyStore.checkpoint(), ring, pair);
    } catch {
      // The verified work or the original sealed ring is already durable.
    }
  }
  if (pending) {
    try {
      return { result, pending: !(await finishPairIntent(pending.daemonId, deviceId)) };
    } catch (error) {
      if (isPermanentRegistrationFailure(error)) throw error;
      // The device is registered. The exact hello is durable even if transport went away.
      return { result, pending: true };
    }
  }
  return { result, pending: false };
}

async function preparePairing(
  pairing: RedeemedPairing,
  code: string,
  deviceId: string,
  pair: CryptoKeyPair,
  encryptionKey: string,
  confirmation: CryptoKey,
): Promise<PendingPair> {
  const devicePoint = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const deviceNonce = randomSalt();
  const { daemonId, inviteId } = pairing;
  const macD = await macDevice(confirmation, {
    daemonId,
    inviteId,
    deviceId,
    devicePoint,
    deviceNonce,
  });
  const hello = {
    inviteId,
    deviceId,
    encryptionKey,
    nonceD: base64url(deviceNonce),
    macD: base64url(macD),
    intentId: crypto.randomUUID(),
  };
  return {
    code,
    daemonId,
    hello,
    confirmKey: confirmation,
    delivered: false,
    expiresAt: Date.now() + pairingLifetime,
  };
}

/**
 * Approves a new Host from the link its install printed. The approval pairs this device with the
 * Host as an invitation does: the link's secret confirms the device to the Host's Daemon and the
 * Daemon to the device. The approval is kept before it is sent, so a lost answer is asked for
 * again, by enrollment work or by opening the same link, with the same pairing.
 */
export async function approveHostFromLink(
  deviceId: string,
  code: string,
  secretBytes: Bytes,
): Promise<void> {
  await enrollmentDevice(deviceId);
  const secret = await importRootKey(exactLength(secretBytes, 32));
  const approval = await keyStore.reserveApproval(await keyStore.checkpoint(), {
    code,
    deviceId,
    inviteId: crypto.randomUUID(),
    redeemProof: base64url(await redeemProof(secret)),
    confirmKey: await confirmKey(secret),
    expiresAt: Date.now() + approvalLifetime,
  });
  const daemonId = await resumeApproval(approval);
  try {
    await finishPairIntent(daemonId, deviceId);
  } catch (error) {
    if (isPermanentRegistrationFailure(error)) throw error;
    // The hello is kept; enrollment work sends it, retrying while the Server is unreachable.
    enrollmentWorkAvailable();
  }
}

/** How long an approval is asked for again: the Server keeps a decided request for a day. */
const approvalLifetime = 24 * 60 * 60 * 1000;

/** Asks for the approval's answer and keeps its pairing's hello in place of it. Returns the Host. */
async function resumeApproval(approval: PendingApproval): Promise<string> {
  const { code, deviceId, inviteId } = approval;
  let pending: PendingPair;
  try {
    if (Date.now() >= approval.expiresAt) throw new InvalidRegistrationUnit(pairingFailedMessage);
    const saved = await keyStore.device(deviceId);
    if (!saved) throw new Error(deviceKeyLostMessage);
    const { pairing } = await api.approveInstall(code, {
      redeemProof: approval.redeemProof,
      inviteId,
    });
    if (!pairing || pairing.inviteId !== inviteId)
      throw new InvalidRegistrationUnit(pairingFailedMessage);
    pending = await preparePairing(
      pairing,
      code,
      deviceId,
      saved.pair,
      await publicKey(saved.pair),
      approval.confirmKey,
    );
  } catch (error) {
    // A refused proof, or a request that is gone or decided otherwise, ends the approval.
    if (isRejectedRedemption(error))
      await keyStore.removeApproval(await keyStore.checkpoint(), deviceId, code);
    throw error;
  }
  await keyStore.completeApproval(await keyStore.checkpoint(), code, pending);
  return pending.daemonId;
}

export async function resumeRegistrationScreen(
  code: string,
  deviceId: string,
): Promise<string | undefined> {
  await enrollmentDevice(deviceId);
  return (await keyStore.pendingPairs(deviceId)).find(
    (pending) => pending.code === code && pending.hello.deviceId === deviceId,
  )?.daemonId;
}

export async function finishPendingPair(daemonId: string, deviceId: string): Promise<boolean> {
  const current = await enrollmentDevice(deviceId);
  if (await keyStore.pending(deviceId, daemonId)) return finishPairIntent(daemonId, deviceId);
  if (current?.id === deviceId && (await syncHostKeyView(daemonId, current)) === "ready")
    return true;
  throw new InvalidRegistrationUnit(pairingFailedMessage);
}

async function finishPairIntent(daemonId: string, deviceId: string): Promise<boolean> {
  const stage = { token: await keyStore.checkpoint() };
  const pending = await keyStore.pending(deviceId, daemonId);
  if (!pending) return false;
  try {
    const saved = await keyStore.device(deviceId);
    if (
      Date.now() >= pending.expiresAt ||
      pending.hello.deviceId !== deviceId ||
      saved?.deviceId !== deviceId
    ) {
      throw new InvalidRegistrationUnit(pairingFailedMessage);
    }
    return await advancePair(stage, daemonId, deviceId, pending, saved.pair);
  } catch (error) {
    if (isPermanentRegistrationFailure(error)) {
      recordTelemetry("host.pairing_result", { tags: { daemonId, status: "rejected" } });
      await keyStore.removePending(stage.token, deviceId, daemonId, pending.hello.intentId);
      reportEnrollmentFailure(pairingFailedMessage);
    }
    throw error;
  }
}

async function advancePair(
  stage: { token: StorageCheckpoint },
  daemonId: string,
  deviceId: string,
  pending: PendingPair,
  deviceKeys: CryptoKeyPair,
): Promise<boolean> {
  if (!pending.delivered) {
    await api.sendPairHello(daemonId, pending.hello.inviteId, pending.hello);
    pending = { ...pending, delivered: true };
    stage.token = await keyStore.putPending(stage.token, pending, pending.hello.intentId);
  }
  const accept = await api.pairResult(daemonId, pending.hello.inviteId);
  recordTelemetry("host.pairing_result", {
    tags: { daemonId, status: accept ? "accepted" : "pending" },
  });
  if (!accept) return false;
  const current = await api.hostKeyView(daemonId);
  let keys: HostKeys | undefined;
  try {
    keys = await verifyPair(deviceId, pending, deviceKeys, current, accept);
  } catch {
    throw new InvalidRegistrationUnit(text("keys.confirmationUnverified"));
  }
  if (keys) {
    await keyStore.completePair(stage.token, deviceId, daemonId, keys, pending.hello.intentId);
    // The pairing began when its hello was made, a pairing lifetime before it expires.
    recordTelemetry("host.pairing_complete", {
      durationMs: Date.now() - (pending.expiresAt - pairingLifetime),
      tags: { daemonId },
    });
    hostKeysChanged(daemonId);
    return true;
  }
  const refresh = {
    ...pending,
    delivered: false,
    hello: { ...pending.hello, intentId: crypto.randomUUID(), refreshAfter: accept.nonceH },
  };
  stage.token = await keyStore.putPending(stage.token, refresh, pending.hello.intentId);
  await api.sendPairHello(daemonId, pending.hello.inviteId, refresh.hello);
  await keyStore.putPending(stage.token, { ...refresh, delivered: true }, refresh.hello.intentId);
  return false;
}

async function verifyPair(
  deviceId: string,
  pair: PendingPair,
  deviceKeys: CryptoKeyPair,
  view: HostKeyView,
  accept: PairAccept,
): Promise<HostKeys | undefined> {
  const { daemonId, hello } = pair;
  if (
    accept.deviceId !== deviceId ||
    accept.inviteId !== hello.inviteId ||
    view.identityKey !== accept.identityKey
  ) {
    throw new Error(text("keys.confirmationMismatch"));
  }
  const devicePoint = new Uint8Array(await crypto.subtle.exportKey("raw", deviceKeys.publicKey));
  const identity = await importIdentity(fromBase64url(accept.identityKey));
  const identityPoint = new Uint8Array(await crypto.subtle.exportKey("raw", identity));
  const proof = {
    hostNonce: fromBase64url(accept.nonceH),
    identityPoint,
    generations: accept.generations.map(({ g, envelope }) => ({
      g,
      envelope: fromBase64url(envelope),
    })),
  };
  if (
    !(await verifyHost(
      pair.confirmKey,
      {
        daemonId,
        inviteId: hello.inviteId,
        deviceId,
        devicePoint,
        deviceNonce: fromBase64url(hello.nonceD),
      },
      proof,
      fromBase64url(accept.macH),
    ))
  )
    throw new Error(text("keys.confirmationMismatch"));
  const keys: HostKeys = { identityKey: accept.identityKey, keys: {} };
  for (const generation of accept.generations) {
    const { key } = await openHostKey(
      daemonId,
      deviceKeys,
      deviceId,
      identity,
      generation,
      generation.envelope,
    );
    const recorded = view.generations.find((item) => item.g === generation.g);
    if (!recorded || (recorded.state !== "active" && recorded.state !== "retiring")) continue;
    if (
      recorded.commitment !== generation.commitment ||
      recorded.removalRevision !== generation.removalRevision ||
      recorded.previousActive !== generation.previousActive
    )
      throw new Error(text("keys.generationMismatch"));
    keys.keys[generation.g] = { key, commitment: generation.commitment };
  }
  const active = view.generations.find(({ state }) => state === "active");
  return active && keys.keys[active.g] ? keys : undefined;
}

function ringEntries(value: unknown): unknown[] {
  if (
    !value ||
    typeof value !== "object" ||
    !("v" in value) ||
    value.v !== 1 ||
    !("hosts" in value) ||
    !Array.isArray(value.hosts)
  ) {
    throw new InvalidRegistrationUnit(text("keys.ringBundleInvalid"));
  }
  return value.hosts;
}

class InvalidRegistrationUnit extends Error {}

function ringSender(value: unknown): RingSender | undefined {
  const from =
    value && typeof value === "object" && "from" in value
      ? (value.from as Partial<RingSender>)
      : null;
  return from &&
    typeof from.deviceId === "string" &&
    typeof from.encryptionKey === "string" &&
    typeof from.link === "string"
    ? { deviceId: from.deviceId, encryptionKey: from.encryptionKey, link: from.link }
    : undefined;
}

/** Records the creator of the Add a device link this device opened as a sibling, and queues the
 * confirmation that lets the creator record this device in turn. */
async function confirmSibling(
  token: StorageCheckpoint,
  deviceId: string,
  pair: CryptoKeyPair,
  sender: RingSender,
  key: CryptoKey,
): Promise<StorageCheckpoint> {
  const encryptionKey = await publicKey(pair);
  const mac = await siblingLinkMac(key, {
    link: sender.link,
    creator: sender.deviceId,
    creatorKey: sender.encryptionKey,
    joiner: deviceId,
    joinerKey: encryptionKey,
  });
  return keyStore.recordSibling(
    token,
    deviceId,
    { deviceId: sender.deviceId, encryptionKey: sender.encryptionKey },
    undefined,
    {
      id: crypto.randomUUID(),
      to: sender.deviceId,
      kind: "link",
      body: JSON.stringify({ link: sender.link, encryptionKey, mac }),
    },
  );
}

/** A confirmation from a device that opened one of this device's Add a device links. */
async function acceptSiblingLink(
  deviceId: string,
  pair: CryptoKeyPair,
  message: DeviceMessage,
): Promise<void> {
  let body: { link?: unknown; encryptionKey?: unknown; mac?: unknown };
  try {
    body = JSON.parse(message.body) as typeof body;
  } catch {
    return;
  }
  const { link, encryptionKey, mac } = body;
  if (typeof link !== "string" || typeof encryptionKey !== "string" || typeof mac !== "string")
    return;
  const pending = (await keyStore.siblingLinks(deviceId)).find((entry) => entry.link === link);
  if (!pending || pending.expiresAt <= Date.now()) return;
  let verified = false;
  try {
    verified = await verifySiblingLinkMac(
      pending.siblingKey,
      {
        link,
        creator: deviceId,
        creatorKey: await publicKey(pair),
        joiner: message.from,
        joinerKey: encryptionKey,
      },
      mac,
    );
  } catch {
    // A malformed key or MAC confirms nothing.
  }
  if (verified)
    await keyStore.recordSibling(
      await keyStore.checkpoint(),
      deviceId,
      { deviceId: message.from, encryptionKey },
      link,
    );
}

/** Reads what the person's other devices sent this one: confirmations of links it made, and
 * deliveries from its siblings, which it keeps as rings to finish. Anything else is dropped. */
async function receiveSiblingMessages(deviceId: string, pair: CryptoKeyPair): Promise<void> {
  const { messages } = await api.deviceMessages();
  for (const message of messages) {
    if (message.kind === "link") {
      await acceptSiblingLink(deviceId, pair, message);
    } else if (message.daemonId) {
      const sibling = await keyStore.sibling(deviceId, message.from);
      if (sibling) {
        try {
          const { ringKey, sealed } = await siblingRing(
            pair.privateKey,
            sibling,
            deviceId,
            message.body,
          );
          await keyStore.reserveRing(await keyStore.checkpoint(), {
            expiresAt: Date.now() + pairingLifetime,
            id: message.id,
            deviceId,
            daemonIds: [message.daemonId],
            sealed,
            ringKey,
            from: sibling.deviceId,
          });
        } catch (error) {
          if (error instanceof DeviceChanged || error instanceof DeviceStorageChanged) throw error;
          // A delivery that is not one is dropped with the acknowledgment.
        }
      }
    }
    await api.acknowledgeDeviceMessage(message.id, deviceId);
  }
}

/** Passes each Host this device gained to its siblings, except the one it came from, then sends
 * what is queued. A sibling the Server no longer counts as one of the person's remembered devices
 * is forgotten. */
async function shareWithSiblings(current: AccessDevice, pair: CryptoKeyPair): Promise<void> {
  const deviceId = current.id;
  for (const share of await keyStore.siblingShares(deviceId)) {
    const siblings = (await keyStore.siblings(deviceId)).filter(
      (sibling) => sibling.deviceId !== share.except,
    );
    let sends: DeviceMessageRequest[] = [];
    if (siblings.length) {
      let host: RingHost;
      try {
        host = await ringHostOf(current, { deviceId, pair }, share.daemonId);
      } catch (error) {
        if (isTransientEnrollmentFailure(error)) throw error;
        // This device cannot verify the Host any more, so it has nothing to pass on.
        await keyStore.queueSiblingSends(await keyStore.checkpoint(), deviceId, share.daemonId, []);
        continue;
      }
      const ring: Ring = { v: 1, hosts: [host] };
      sends = await Promise.all(
        siblings.map(async (sibling) => ({
          id: crypto.randomUUID(),
          to: sibling.deviceId,
          kind: "ring" as const,
          daemonId: share.daemonId,
          body: await sealSiblingRing(pair.privateKey, sibling, deviceId, ring),
        })),
      );
    }
    await keyStore.queueSiblingSends(await keyStore.checkpoint(), deviceId, share.daemonId, sends);
  }
  let failure: unknown;
  for (const send of await keyStore.siblingSends(deviceId)) {
    try {
      await api.sendDeviceMessage(send, deviceId);
      await keyStore.finishSiblingSend(await keyStore.checkpoint(), deviceId, send, false);
    } catch (error) {
      if (!isPermanentRegistrationFailure(error)) {
        failure ??= error;
        continue;
      }
      const gone = error instanceof ApiError && error.status === 404;
      await keyStore.finishSiblingSend(await keyStore.checkpoint(), deviceId, send, gone);
    }
  }
  if (failure) throw failure;
}

function ringHost(value: unknown): RingHost {
  const host = value as Partial<RingHost> | null;
  if (
    !host ||
    typeof host.daemonId !== "string" ||
    typeof host.identityKey !== "string" ||
    !Array.isArray(host.keys) ||
    host.keys.some(
      (key: RingKey | null) =>
        !key ||
        !Number.isInteger(key.g) ||
        typeof key.key !== "string" ||
        typeof key.statement !== "string" ||
        typeof key.signature !== "string",
    )
  ) {
    throw new InvalidRegistrationUnit(text("keys.ringHostKeyInvalid"));
  }
  return { daemonId: host.daemonId, identityKey: host.identityKey, keys: host.keys };
}

export function isPermanentRegistrationFailure(error: unknown): boolean {
  return (
    error instanceof InvalidRegistrationUnit ||
    (error instanceof ApiError && [400, 401, 403, 404, 410, 422].includes(error.status))
  );
}

export function isTransientEnrollmentFailure(error: unknown): boolean {
  return (
    error instanceof ApiConnectionError ||
    (error instanceof ApiError && ([408, 425, 429].includes(error.status) || error.status >= 500))
  );
}

export async function checkHostKeyStatus(
  load: () => Promise<HostKeyStatus>,
  checking: () => void,
): Promise<HostKeyStatus> {
  try {
    return await load();
  } catch (error) {
    if (!isTransientEnrollmentFailure(error)) return "checkFailed";
    checking();
    throw error;
  }
}

/**
 * Notification keys have one unit per Host and installation. Pending units can await a
 * Host key, then save one exact request before sending. A stale-generation rejection
 * moves the unit back to pending. Acceptance or permanent failure ends that unit.
 */
export async function publishNotificationKey(installationId: string, notificationKey: string) {
  const token = await keyStore.checkpoint();
  const { device } = await api.authStatus();
  if (!device || device.id !== token.device) return;
  const previous = (await keyStore.notificationInstallations(device.id)).find(
    (entry) => entry.installationId === installationId,
  );
  // A changed language is delivered again, so the Hosts write this app's notices in it.
  if (previous?.notificationKey !== notificationKey || previous.language !== language) {
    await keyStore.putNotificationInstallation(token, device.id, {
      installationId,
      notificationKey,
      language,
      completed: [],
    });
    enrollmentWorkAvailable();
  }
}

export async function forgetNotificationInstallation(installationId: string) {
  const token = await keyStore.checkpoint();
  const { device } = await api.authStatus();
  if (!device || device.id !== token.device) return;
  await keyStore.removeNotificationInstallation(token, device.id, installationId);
}

async function resumeNotificationKeyDeliveries(deviceId: string, changed?: string) {
  const { grantedHostIds } = await import("../host-operations");
  let token = await keyStore.checkpoint();
  if (token.device !== deviceId) return;
  const installations = new Map(
    (await keyStore.notificationInstallations(deviceId)).map((entry) => [
      entry.installationId,
      entry,
    ]),
  );
  for (const daemonId of grantedHostIds().filter((id) => !changed || changed === id)) {
    for (const install of installations.values()) {
      if (install.completed.includes(daemonId)) continue;
      const existing = await keyStore.notificationKeyDelivery(
        deviceId,
        daemonId,
        install.installationId,
      );
      if (
        existing?.notificationKey === install.notificationKey &&
        existing.language === install.language
      )
        continue;
      token = await keyStore.putNotificationKeyDelivery(token, deviceId, {
        daemonId,
        installationId: install.installationId,
        notificationKey: install.notificationKey,
        language: install.language,
        expiresAt: Math.floor(Date.now() / 1000) + 7 * 86400,
      });
    }
  }
  let retry: unknown;
  for (const unit of await keyStore.notificationKeyDeliveries(deviceId)) {
    if (changed && unit.daemonId !== changed) continue;
    const installation = installations.get(unit.installationId);
    if (
      !installation ||
      installation.notificationKey !== unit.notificationKey ||
      installation.language !== unit.language
    ) {
      token = await keyStore.removeNotificationKeyDelivery(token, deviceId, unit);
      continue;
    }
    const finish = async () => {
      installation.completed.push(unit.daemonId);
      token = await keyStore.completeNotificationKeyDelivery(token, deviceId, unit, installation);
    };
    try {
      if (unit.expiresAt <= Math.floor(Date.now() / 1000))
        throw new InvalidRegistrationUnit(text("keys.notificationKeyFailed"));
      let request = unit.request;
      if (!request) {
        const active = relayKeys.get(unit.daemonId);
        if (!active || active.deviceId !== deviceId) continue;
        const sealed = await sealValue(
          active.root,
          unit.daemonId,
          active.generation,
          "rpc.notificationKey",
          {
            deviceId,
            installationId: unit.installationId,
            notificationKey: unit.notificationKey,
            language: unit.language,
          },
        );
        request = { intentId: crypto.randomUUID(), sealed };
        token = await keyStore.putNotificationKeyDelivery(token, deviceId, { ...unit, request });
      }
      await api.sendHostDelivery(unit.daemonId, request, deviceId);
      await finish();
    } catch (error) {
      if (isPermanentRegistrationFailure(error)) {
        await finish();
        reportEnrollmentFailure(text("keys.notificationKeyFailed"));
      } else {
        if (isStaleGeneration(error))
          token = await keyStore.putNotificationKeyDelivery(token, deviceId, {
            ...unit,
            request: undefined,
          });
        retry ??= error;
      }
    }
  }
  if (retry) throw retry;
}

/** Resume durable registration work on the affected Host, or all Hosts after reconnect. */
export async function resumeEnrollmentWork(deviceId: string, daemonId?: string): Promise<void> {
  if ((await keyStore.checkpoint()).device !== deviceId) return;
  const { grantedHostIds } = await import("../host-operations");
  const applies = (id: string) => !daemonId || id === daemonId;
  const [
    allPairs,
    allInvitations,
    rings,
    installations,
    keyDeliveries,
    links,
    shares,
    sends,
    approvals,
  ] = await Promise.all([
    keyStore.pendingPairs(deviceId),
    keyStore.pendingHostInvitations(deviceId),
    keyStore.pendingRings(deviceId),
    keyStore.notificationInstallations(deviceId),
    keyStore.notificationKeyDeliveries(deviceId),
    keyStore.siblingLinks(deviceId),
    keyStore.siblingShares(deviceId),
    keyStore.siblingSends(deviceId),
    keyStore.approvals(deviceId),
  ]);
  const pairs = (entries: typeof allPairs) => entries.filter((entry) => applies(entry.daemonId));
  const invitations = allInvitations.filter((entry) => applies(entry.daemonId) && !entry.delivered);
  const pendingRings = rings.filter((entry) => !daemonId || entry.daemonIds.includes(daemonId));
  const targets = grantedHostIds().filter(
    (id) => applies(id) && relayKeys.get(id)?.deviceId === deviceId,
  );
  const notices =
    keyDeliveries.some((entry) => targets.includes(entry.daemonId)) ||
    installations.some((entry) => targets.some((id) => !entry.completed.includes(id)));
  // A sibling's delivery is announced with its Host, whose active key this device lacks: it never
  // had the Host, or kept only an earlier generation's key after leaving it. A confirmation of a
  // link this device made is read while the link is waiting for one.
  const awaitingLink = links.some((link) => link.expiresAt > Date.now());
  const inbox =
    awaitingLink || (daemonId !== undefined && relayKeys.get(daemonId)?.deviceId !== deviceId);
  const siblingWork = shares.length > 0 || sends.length > 0;
  if (
    !pairs(allPairs).length &&
    !invitations.length &&
    !pendingRings.length &&
    !notices &&
    !inbox &&
    !siblingWork &&
    !approvals.length
  )
    return;

  const current = (await api.authStatus()).device;
  if (current?.id !== deviceId) return;
  const saved = await keyStore.device(deviceId);
  if (!saved) return;
  let failure: unknown;
  // Siblings are remembered devices only; the Server keeps no messages for temporary ones.
  if (inbox && current.kind === "device") {
    try {
      await receiveSiblingMessages(deviceId, saved.pair);
    } catch (error) {
      failure ??= error;
    }
  }
  // An approval whose answer was lost is asked for again; its hello then joins the pairs, which
  // are read again so this pass sends it.
  for (const approval of approvals) {
    if (approval.deviceId !== deviceId) continue;
    try {
      await resumeApproval(approval);
    } catch (error) {
      if (!isPermanentRegistrationFailure(error)) failure ??= error;
    }
  }
  for (const pending of pairs(
    approvals.length ? await keyStore.pendingPairs(deviceId) : allPairs,
  )) {
    if (pending.hello.deviceId !== deviceId) continue;
    try {
      await finishPairIntent(pending.daemonId, deviceId);
    } catch (error) {
      if (!isPermanentRegistrationFailure(error)) failure ??= error;
    }
  }
  for (const delivery of invitations) {
    if (delivery.deviceId !== deviceId) continue;
    try {
      const token = await keyStore.checkpoint();
      const current = (await keyStore.pendingHostInvitations(deviceId)).find(
        (entry) => entry.issue.intentId === delivery.issue.intentId,
      );
      if (current) await advanceHostInvitation(token, current);
    } catch (error) {
      if (!isPermanentRegistrationFailure(error)) failure ??= error;
    }
  }
  // Deliveries just received are finished with the rings already waiting.
  for (const ring of await keyStore.pendingRings(deviceId)) {
    if (ring.deviceId !== deviceId || (daemonId && !ring.daemonIds.includes(daemonId))) continue;
    try {
      const token = await keyStore.checkpoint();
      const pending = await keyStore.ring(deviceId, ring.id);
      if (pending) await finishRing(token, pending, saved.pair);
    } catch (error) {
      failure ??= error;
    }
  }
  if (current.kind === "device") {
    try {
      await shareWithSiblings(current, saved.pair);
    } catch (error) {
      failure ??= error;
    }
  }
  if (notices) {
    try {
      await resumeNotificationKeyDeliveries(deviceId, daemonId);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

async function showHostInvitation(token: StorageCheckpoint, intent: PendingHostInvitation) {
  const receipt = await advanceHostInvitation(token, intent);
  const result = invitationLink(receipt, await hostInvitationSecret(intent.seed), []);
  return {
    ...result,
    presented: async () => {
      const token = await keyStore.checkpoint();
      if (
        token.device === intent.deviceId &&
        (await api.authStatus()).device?.id === intent.deviceId
      )
        await keyStore.removeHostInvitation(token, intent.deviceId, intent.issue.intentId);
    },
  };
}

async function advanceHostInvitation(
  token: StorageCheckpoint,
  intent: PendingHostInvitation,
): Promise<AccessInvite> {
  try {
    if (Date.now() >= intent.expiresAt) throw new InvalidRegistrationUnit(inviteFailedMessage);
    let receipt = intent.receipt;
    if (!receipt) {
      receipt = await api.storeAccessInvite(intent.issue, intent.deviceId);
      if (receipt.inviteId !== intent.issue.intentId) {
        throw new InvalidRegistrationUnit(inviteFailedMessage);
      }
      intent = { ...intent, receipt };
      token = await keyStore.putHostInvitation(token, intent);
    }
    if (Date.now() >= Date.parse(receipt.expiresAt)) {
      throw new InvalidRegistrationUnit(inviteFailedMessage);
    }
    if (!intent.delivered) {
      await api.sendHostDelivery(intent.daemonId, intent.request, intent.deviceId);
      intent = { ...intent, delivered: true };
      token = await keyStore.putHostInvitation(token, intent);
    }
    return receipt;
  } catch (error) {
    if (isPermanentRegistrationFailure(error) || isStaleGeneration(error)) {
      await keyStore.removeHostInvitation(token, intent.deviceId, intent.issue.intentId);
      reportEnrollmentFailure(inviteFailedMessage);
      throw new InvalidRegistrationUnit(inviteFailedMessage);
    }
    throw error;
  }
}

function isStaleGeneration(error: unknown): boolean {
  return error instanceof ApiError && error.code === "key_generation_stale";
}

async function prepareRingHost(
  ring: PendingRing,
  pair: CryptoKeyPair,
  entry: RingHost,
): Promise<RingHostWork> {
  const { daemonId, identityKey } = entry;
  if (!ring.daemonIds.includes(daemonId)) throw new InvalidRegistrationUnit(keyMissingMessage);
  const [view, pin] = await Promise.all([
    api.hostKeyView(daemonId),
    keyStore.host(ring.deviceId, daemonId),
  ]);
  if ((pin && pin.identityKey !== identityKey) || view.identityKey !== identityKey) {
    throw new InvalidRegistrationUnit(identityChangedMessage);
  }
  try {
    const identity = await importIdentity(fromBase64url(identityKey));
    const keys: HostKeys = { identityKey, keys: {} };
    const envelopes: RingHostWork["envelopes"] = [];
    for (const wrapped of entry.keys) {
      const statement = view.generations.find(
        ({ g, state }) => g === wrapped.g && (state === "active" || state === "retiring"),
      );
      if (!statement) continue;
      if (
        statement.signature !== wrapped.signature ||
        wrapped.statement !== base64url(hostKeyInfo(daemonId, statement))
      ) {
        throw new InvalidRegistrationUnit(text("keys.ringGenerationMismatch"));
      }
      const root = fromBase64url(wrapped.key);
      const key = await importHostKey(daemonId, identity, statement, root);
      const envelope = await sealEnvelope(
        pair.publicKey,
        envelopeInfo(daemonId, wrapped.g, ring.deviceId),
        root,
      );
      envelopes.push({
        g: wrapped.g,
        envelope: base64url(envelope),
        intentId: crypto.randomUUID(),
      });
      keys.keys[wrapped.g] = { key, commitment: statement.commitment };
    }
    if (!envelopes.length) throw new Error(keyMissingMessage);
    // A Host gained, or regained after leaving it with only earlier generations' keys.
    const gained = !pin || Object.keys(keys.keys).some((g) => !pin.keys[Number(g)]);
    return { daemonId, keys, envelopes, gained };
  } catch {
    throw new InvalidRegistrationUnit(text("keys.ringHostKeyUnverified"));
  }
}

async function finishRing(
  token: StorageCheckpoint,
  ring: PendingRing,
  pair: CryptoKeyPair,
): Promise<void> {
  if (Date.now() >= ring.expiresAt) {
    await keyStore.removeRing(token, ring.deviceId, ring.id, ring.revision);
    reportEnrollmentFailure(ringFailedMessage);
    return;
  }
  let entries: unknown[] = [];
  let opened: unknown;
  if (!ring.units || ring.units.some((unit) => !unit.work)) {
    let personal: string | undefined;
    try {
      opened = await openRing(ring.ringKey, fromBase64url(ring.sealed));
      entries = ringEntries(opened);
      if (
        opened &&
        typeof opened === "object" &&
        "drafts" in opened &&
        typeof opened.drafts === "string"
      ) {
        personal = opened.drafts;
      }
    } catch {
      await keyStore.removeRing(token, ring.deviceId, ring.id, ring.revision);
      reportEnrollmentFailure(ringFailedMessage);
      return;
    }
    if (personal) {
      token = await storeDraftSecret(token, ring.deviceId, personal);
      try {
        await draftKeys(ring.deviceId);
      } catch (error) {
        if (!(error instanceof PairRequired || error instanceof DraftKeyLost)) throw error;
        reportEnrollmentFailure(ringFailedMessage);
      }
      token = await keyStore.checkpoint();
    }
  }
  const units: RingUnit[] = ring.units ?? entries.map((_, index) => ({ index }));
  const work: PendingRing & { units: RingUnit[] } = { ...ring, units };
  if (!ring.units && ring.siblingKey) {
    // The link's creator becomes a sibling, and learns this device's key confirmed the same way.
    const sender = ringSender(opened);
    // Every Add a device ring names the device that made it.
    if (!sender) {
      await keyStore.removeRing(token, ring.deviceId, ring.id, ring.revision);
      reportEnrollmentFailure(ringFailedMessage);
      return;
    }
    if (sender.deviceId !== ring.deviceId) {
      token = await confirmSibling(token, ring.deviceId, pair, sender, ring.siblingKey);
      work.from = sender.deviceId;
    }
    delete work.siblingKey;
  }
  if (!units.length) {
    await keyStore.removeRing(token, ring.deviceId, ring.id, ring.revision);
    return;
  }
  if (!ring.units) token = await keyStore.putRing(token, work);
  let failure: unknown;
  for (const unit of units) {
    const remaining = () => ({ ...work, units: work.units.filter((item) => item !== unit) });
    try {
      const host = unit.work ?? (await prepareRingHost(ring, pair, ringHost(entries[unit.index])));
      if (!unit.work) {
        unit.work = host;
        token = await keyStore.putRing(token, work);
      }
      for (const envelope of host.envelopes) {
        await api.uploadSelfEnvelope(host.daemonId, envelope, ring.deviceId);
        host.envelopes = host.envelopes.slice(1);
        token = await keyStore.putRing(token, work);
      }
      token = await deliverIntroduction(token, work, host, pair);
      const next = remaining();
      token = await keyStore.finishRingHost(token, next, host);
      work.units = next.units;
      work.revision = next.revision;
    } catch (error) {
      if (isPermanentRegistrationFailure(error) || isStaleGeneration(error)) {
        const next = remaining();
        try {
          if (next.units.length) token = await keyStore.putRing(token, next);
          else await keyStore.removeRing(token, ring.deviceId, ring.id, work.revision);
          work.units = next.units;
          work.revision = next.revision;
          reportEnrollmentFailure(ringFailedMessage);
        } catch (storageError) {
          failure ??= storageError;
        }
      } else {
        failure ??= error;
      }
    }
  }
  if (failure) throw failure;
}

async function deliverIntroduction(
  token: StorageCheckpoint,
  ring: PendingRing,
  host: RingHostWork,
  pair: CryptoKeyPair,
): Promise<StorageCheckpoint> {
  if (!host.introduction) {
    const view = await api.hostKeyView(host.daemonId);
    if (view.identityKey !== host.keys.identityKey)
      throw new InvalidRegistrationUnit(identityChangedMessage);
    const active = view.generations.find(({ state }) => state === "active");
    const authorized = active && host.keys.keys[active.g];
    if (!active || !authorized || authorized.commitment !== active.commitment)
      throw new InvalidRegistrationUnit(ringFailedMessage);
    host.introduction = {
      intentId: crypto.randomUUID(),
      sealed: await sealValue(authorized.key, host.daemonId, active.g, "rpc.introduce", {
        deviceId: ring.deviceId,
        encryptionKey: await publicKey(pair),
      }),
    };
    token = await keyStore.putRing(token, ring);
  }
  await api.sendHostDelivery(host.daemonId, host.introduction, ring.deviceId);
  return token;
}
