import { afterEach, beforeEach, expect, test, vi } from "vitest";
import vectors from "../../../daemon/src/e2e/vectors.json";
import { ApiError, api } from "../api";
import type {
  AccessDevice,
  DeviceMessageRequest,
  HostKeyGeneration,
  HostKeyView,
} from "../generated/v3-http-api.schema";
import { base64url, fromBase64url } from "./bytes";
import { importRootKey, label } from "./crypto";
import { draftKeys, draftSecret, PairRequired, storeDraftSecret } from "./draft-key";
import {
  approveHostFromLink,
  createKeyInvitation,
  enrollmentNotice,
  finishPendingPair,
  invalidateRelayHostKey,
  loadDeviceSession,
  preserveEnrollmentNotice,
  publishNotificationKey,
  redeemedElsewhereMessage,
  redeemKeyInvitation,
  restoreEnrollmentNotice,
  resumeEnrollmentWork,
  resumeKeyInvitation,
  resumeRegistrationScreen,
  signOutDevice,
  syncHostKeys,
} from "./enrollment";
import { envelopeInfo, sealEnvelope } from "./hpke";
import {
  confirmKey,
  macHost,
  openRing,
  redeemProof,
  ringKey,
  sealRing,
  verifyDevice,
} from "./identity";
import {
  DEVICE_KEY_DATABASE,
  keyStore,
  type PendingApproval,
  type PendingHostInvitation,
  type PendingPair,
  type PendingRing,
  type RedeemIntent,
  type ShareIssuance,
  type Sibling,
  type SiblingLink,
  type SiblingShare,
  type StorageCheckpoint,
} from "./key-store";
import { issueShare } from "./share-keys";
import {
  sealSiblingRing,
  siblingKey,
  siblingLinkMac,
  siblingRing,
  verifySiblingLinkMac,
} from "./siblings";
import { openValue } from "./values";

const { stoa } = vectors;
let rings: Map<string, PendingRing>;
/** This device's siblings, links, gained Hosts and queued messages, in memory. */
let siblingStore: {
  siblings: Map<string, Sibling>;
  links: Map<string, SiblingLink>;
  shares: Map<string, SiblingShare>;
  sends: Map<string, DeviceMessageRequest>;
};
let inviteDeliveries: Map<string, PendingHostInvitation>;

const { daemonId, deviceId, generation } = stoa;
const device: AccessDevice = {
  id: deviceId,
  name: "Test device",
  kind: "device",
  current: true,
  own: true,
  createdAt: "2026-12-01T00:00:00Z",
  lastActiveAt: "2026-12-01T00:00:00Z",
};

const generationView: HostKeyGeneration = {
  g: generation,
  envelopeSource: "pair",
  commitment: stoa.value.commitment,
  signature: stoa.statement.signature,
  removalRevision: stoa.removalRevision,
  previousActive: stoa.previousActive,
  state: "active",
  envelope: stoa.envelope.sealed,
};
const view: HostKeyView = {
  keysMissing: false,
  rotationPending: false,
  identityKey: stoa.statement.identitySpki,
  generations: [generationView],
};

let pair: CryptoKeyPair;
function snapshot(device: string | null = deviceId, revision?: number): StorageCheckpoint {
  return { device, revision } as StorageCheckpoint;
}

beforeEach(async () => {
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const point = fromBase64url(stoa.envelope.recipientPoint);
  pair = {
    publicKey: await crypto.subtle.importKey("raw", point, curve, true, []),
    privateKey: await crypto.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        d: stoa.envelope.recipientScalar,
        x: base64url(point.subarray(1, 33)),
        y: base64url(point.subarray(33, 65)),
      },
      curve,
      false,
      ["deriveBits"],
    ),
  };
  vi.spyOn(api, "authStatus").mockResolvedValue({ authenticated: true, device });
  let draftEnvelope: string | undefined;
  vi.spyOn(keyStore, "draftEnvelope").mockImplementation(async () => draftEnvelope);
  vi.spyOn(keyStore, "putDraftEnvelope").mockImplementation(async (token, _id, value) => {
    draftEnvelope = value;
    return token;
  });
  vi.spyOn(api, "draftEnrollment").mockImplementation(async (_device, body) => ({
    commitment: (body as { commitment: string }).commitment,
  }));
  vi.spyOn(keyStore, "currentDeviceId").mockResolvedValue(deviceId);
  vi.spyOn(keyStore, "device").mockResolvedValue({ deviceId, pair });
  vi.spyOn(keyStore, "host").mockResolvedValue(undefined);
  vi.spyOn(keyStore, "pending").mockResolvedValue(undefined);
  vi.spyOn(keyStore, "pendingPairs").mockResolvedValue([]);
  vi.spyOn(keyStore, "notificationKeyDeliveries").mockResolvedValue([]);
  vi.spyOn(keyStore, "notificationInstallations").mockResolvedValue([]);
  vi.spyOn(keyStore, "putDevice").mockImplementation(async (token) => token);
  vi.spyOn(keyStore, "putHost").mockImplementation(async (token) => token);
  vi.spyOn(keyStore, "completePair").mockResolvedValue(undefined);
  vi.spyOn(keyStore, "checkpoint").mockImplementation(async () =>
    snapshot((await keyStore.currentDeviceId()) ?? null),
  );
  vi.spyOn(keyStore, "assertCheckpoint").mockResolvedValue(undefined);
  vi.spyOn(keyStore, "clearAfterObservation").mockResolvedValue(true);
  vi.spyOn(keyStore, "redemption").mockResolvedValue(undefined);
  vi.spyOn(keyStore, "reserveRedemption").mockImplementation(async (token, id, candidate) => {
    const pending = await keyStore.redemption(id);
    if (pending) return { value: pending, token };
    return { value: candidate, token: await keyStore.putRedemption(token, id, candidate) };
  });
  vi.spyOn(keyStore, "relayHost").mockImplementation((id, host) => keyStore.host(id, host));
  rings = new Map();
  vi.spyOn(keyStore, "saveRedeemedDevice").mockImplementation(
    async (_token, _device, _replace, _pair, ring) => {
      if (ring) rings.set(ring.id, structuredClone(ring));
      return true;
    },
  );
  vi.spyOn(keyStore, "pendingRings").mockImplementation(async () =>
    [...rings.values()].map((ring) => structuredClone(ring)),
  );
  vi.spyOn(keyStore, "ring").mockImplementation(async (_device, id) => {
    const ring = rings.get(id);
    return ring && structuredClone(ring);
  });
  vi.spyOn(keyStore, "putRing").mockImplementation(async (token, ring) => {
    rings.set(ring.id, structuredClone(ring));
    return token;
  });
  vi.spyOn(keyStore, "removeRing").mockImplementation(async (_token, _device, id) => {
    rings.delete(id);
  });
  vi.spyOn(keyStore, "finishRingHost").mockImplementation(async (token, ring, host) => {
    if (ring.units?.length) rings.set(ring.id, structuredClone(ring));
    else rings.delete(ring.id);
    return keyStore.putHost(token, ring.deviceId, host.daemonId, host.keys);
  });
  vi.spyOn(keyStore, "putRedemption").mockImplementation(async (token) => token);
  vi.spyOn(keyStore, "removeRedemption").mockResolvedValue(undefined);
  vi.spyOn(keyStore, "putPending").mockImplementation(async (token) => token);
  vi.spyOn(keyStore, "removePending").mockResolvedValue(undefined);
  vi.spyOn(api, "hostKeyView").mockResolvedValue(view);
  inviteDeliveries = new Map();
  vi.spyOn(keyStore, "pendingHostInvitations").mockImplementation(async () => [
    ...inviteDeliveries.values(),
  ]);
  vi.spyOn(keyStore, "reserveHostInvitation").mockImplementation(async (token, candidate) => {
    const previous = [...inviteDeliveries.values()].find(
      (entry) => entry.daemonId === candidate.daemonId,
    );
    if (previous) return { value: previous, token };
    return { value: candidate, token: await keyStore.putHostInvitation(token, candidate) };
  });
  vi.spyOn(keyStore, "putHostInvitation").mockImplementation(async (token, delivery) => {
    inviteDeliveries.set(delivery.issue.intentId, structuredClone(delivery));
    return token;
  });
  vi.spyOn(keyStore, "removeHostInvitation").mockImplementation(async (token, _device, id) => {
    inviteDeliveries.delete(id);
    return token;
  });
  siblingStore = { siblings: new Map(), links: new Map(), shares: new Map(), sends: new Map() };
  vi.spyOn(keyStore, "approvals").mockResolvedValue([]);
  vi.spyOn(api, "sendDeviceMessage").mockResolvedValue(undefined);
  vi.spyOn(keyStore, "siblings").mockImplementation(async () => [
    ...siblingStore.siblings.values(),
  ]);
  vi.spyOn(keyStore, "sibling").mockImplementation(async (_device, id) =>
    siblingStore.siblings.get(id),
  );
  vi.spyOn(keyStore, "siblingLinks").mockImplementation(async () => [
    ...siblingStore.links.values(),
  ]);
  vi.spyOn(keyStore, "putSiblingLink").mockImplementation(async (token, _device, link) => {
    siblingStore.links.set(link.link, link);
    return token;
  });
  vi.spyOn(keyStore, "recordSibling").mockImplementation(
    async (token, _device, sibling, link, send) => {
      siblingStore.siblings.set(sibling.deviceId, sibling);
      if (link) siblingStore.links.delete(link);
      if (send) siblingStore.sends.set(send.id, send);
      return token;
    },
  );
  vi.spyOn(keyStore, "siblingShares").mockImplementation(async () => [
    ...siblingStore.shares.values(),
  ]);
  vi.spyOn(keyStore, "queueSiblingSends").mockImplementation(
    async (token, _device, daemon, sends) => {
      for (const send of sends) siblingStore.sends.set(send.id, send);
      siblingStore.shares.delete(daemon);
      return token;
    },
  );
  vi.spyOn(keyStore, "siblingSends").mockImplementation(async () => [
    ...siblingStore.sends.values(),
  ]);
  vi.spyOn(keyStore, "finishSiblingSend").mockImplementation(
    async (token, _device, send, forget) => {
      siblingStore.sends.delete(send.id);
      if (forget) siblingStore.siblings.delete(send.to);
      return token;
    },
  );
  vi.spyOn(keyStore, "reserveRing").mockImplementation(async (token, ring) => {
    if (!rings.has(ring.id)) rings.set(ring.id, structuredClone(ring));
    return token;
  });
  const queues = new Map<string, Promise<void>>();
  vi.stubGlobal("navigator", {
    locks: {
      request: (name: string, action: () => Promise<unknown>) => {
        const operation = (queues.get(name) ?? Promise.resolve()).then(action);
        queues.set(
          name,
          operation.then(
            () => undefined,
            () => undefined,
          ),
        );
        return operation;
      },
    },
  });
});
afterEach(() => {
  enrollmentNotice.set(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("a device cannot first pin a Host merely from access or a Server envelope", async () => {
  vi.mocked(api.hostKeyView).mockResolvedValue(view);
  expect(await syncHostKeys(daemonId, device)).toBe("missing");
  expect(keyStore.putHost).not.toHaveBeenCalled();
});

test("rejects an unverified generation after a relink", async () => {
  vi.mocked(keyStore.host).mockResolvedValue({
    identityKey: stoa.statement.identitySpki,
    keys: {},
  });
  vi.mocked(api.hostKeyView).mockResolvedValue({
    ...view,
    generations: [{ ...generationView, previousActive: stoa.previousActive - 1 }],
  });
  await expect(syncHostKeys(daemonId, device)).rejects.toThrow("서명이 맞지 않습니다");
  expect(keyStore.putHost).not.toHaveBeenCalled();
});

test("rejects a substituted key in an otherwise eligible self envelope", async () => {
  vi.mocked(keyStore.host).mockResolvedValue({
    identityKey: stoa.statement.identitySpki,
    keys: {},
  });
  const forged = await sealEnvelope(
    pair.publicKey,
    envelopeInfo(daemonId, generation, deviceId),
    new Uint8Array(32),
  );
  vi.mocked(api.hostKeyView).mockResolvedValue({
    ...view,
    generations: [{ ...generationView, envelope: base64url(forged) }],
  });
  await expect(syncHostKeys(daemonId, device)).rejects.toThrow("commitment");
  expect(keyStore.putHost).not.toHaveBeenCalled();
});

const ringHost = {
  daemonId,
  identityKey: stoa.statement.identitySpki,
  keys: [
    {
      g: generation,
      key: stoa.value.hostKey,
      statement: stoa.statement.bytes,
      signature: stoa.statement.signature,
    },
  ],
};

/** Another of the person's devices, with its own key pair. */
async function otherDevice(id: string) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const encryptionKey = base64url(
    new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)),
  );
  return { deviceId: id, encryptionKey, pair };
}

/** The device that made an Add a device link, as its ring names it. */
const linkCreator = {
  deviceId: "00000000-0000-7000-8000-0000000000c0",
  encryptionKey: stoa.envelope.recipientSpki,
  link: base64url(new Uint8Array(16).fill(5)),
};

async function invitationRing(
  from: { deviceId: string; encryptionKey: string; link: string } = linkCreator,
) {
  const secretBytes = fromBase64url(stoa.pair.secret);
  const secret = await importRootKey(secretBytes);
  return sealRing(await ringKey(secret), {
    v: 1,
    from,
    hosts: [
      {
        daemonId,
        identityKey: stoa.statement.identitySpki,
        keys: [
          {
            g: generation,
            key: stoa.value.hostKey,
            statement: stoa.statement.bytes,
            signature: stoa.statement.signature,
          },
        ],
      },
    ],
  });
}
test("an already registered keyless device gets only the ring keys and introduces itself", async () => {
  const secretBytes = fromBase64url(stoa.pair.secret);
  const ring = await invitationRing();
  vi.spyOn(api, "redeemAccess").mockResolvedValue({
    deviceId,
    daemonIds: [daemonId],
    ring: base64url(ring),
  });
  const upload = vi.spyOn(api, "uploadSelfEnvelope").mockResolvedValue(undefined);
  const deliver = vi.spyOn(api, "sendHostDelivery").mockResolvedValue(undefined);

  await redeemKeyInvitation(deviceId, "ABCDE-FGHJK", secretBytes, "Test device", true);
  expect(api.redeemAccess).toHaveBeenCalledWith(
    expect.objectContaining({
      redeemProof: stoa.pair.redeemProof,
      encryptionKey: stoa.envelope.recipientSpki,
    }),
    deviceId,
  );
  expect(upload).toHaveBeenCalledOnce();
  expect(keyStore.putHost).toHaveBeenCalledWith(expect.anything(), deviceId, daemonId, {
    identityKey: stoa.statement.identitySpki,
    keys: {
      [generation]: {
        key: expect.objectContaining({ extractable: false }),
        commitment: stoa.value.commitment,
      },
    },
  });
  const sealed = deliver.mock.calls[0]?.[1].sealed;
  if (!sealed) throw new Error("Expected a sealed introduction");
  const root = await importRootKey(fromBase64url(stoa.value.hostKey));
  expect(await openValue(root, daemonId, generation, "rpc.introduce", sealed)).toEqual({
    deviceId,
    encryptionKey: stoa.envelope.recipientSpki,
  });
});

test("an Add a device link makes its creator and the device that opens it siblings", async () => {
  const link = base64url(new Uint8Array(16).fill(3));
  const creator = await otherDevice("00000000-0000-7000-8000-00000000000c");
  const from = { deviceId: creator.deviceId, encryptionKey: creator.encryptionKey, link };
  vi.spyOn(api, "redeemAccess").mockResolvedValue({
    deviceId,
    daemonIds: [daemonId],
    ring: base64url(await invitationRing(from)),
  });
  vi.spyOn(api, "uploadSelfEnvelope").mockResolvedValue(undefined);
  vi.spyOn(api, "sendHostDelivery").mockResolvedValue(undefined);
  await redeemKeyInvitation(
    deviceId,
    "ABCDE-FGHJK",
    fromBase64url(stoa.pair.secret),
    "Test device",
    true,
  );
  // The opener records the creator from the ring, which only the link's secret opens.
  expect([...siblingStore.siblings.values()]).toEqual([
    { deviceId: creator.deviceId, encryptionKey: creator.encryptionKey },
  ]);
  // Its confirmation proves its own key to the creator with the same secret.
  const [confirmation] = siblingStore.sends.values();
  expect(confirmation).toMatchObject({ to: creator.deviceId, kind: "link" });
  const body = JSON.parse(confirmation?.body ?? "{}");
  expect(body).toMatchObject({ link, encryptionKey: stoa.envelope.recipientSpki });
  const key = await siblingKey(await importRootKey(fromBase64url(stoa.pair.secret)));
  const transcript = {
    link,
    creator: creator.deviceId,
    creatorKey: creator.encryptionKey,
    joiner: deviceId,
    joinerKey: stoa.envelope.recipientSpki,
  };
  expect(await verifySiblingLinkMac(key, transcript, body.mac)).toBe(true);
  // The Hosts the ring carried came from the creator, so they are not passed back to it.
  expect(rings.size).toBe(0);
});

test("an Add a device ring that names no creator is refused", async () => {
  const secret = await importRootKey(fromBase64url(stoa.pair.secret));
  vi.spyOn(api, "redeemAccess").mockResolvedValue({
    deviceId,
    daemonIds: [daemonId],
    ring: base64url(await sealRing(await ringKey(secret), { v: 1, hosts: [ringHost] })),
  });
  const upload = vi.spyOn(api, "uploadSelfEnvelope").mockResolvedValue(undefined);
  await redeemKeyInvitation(
    deviceId,
    "ABCDE-FGHJK",
    fromBase64url(stoa.pair.secret),
    "Test device",
    true,
  );
  expect(upload).not.toHaveBeenCalled();
  expect(rings.size).toBe(0);
  expect(siblingStore.siblings.size).toBe(0);
  expect(enrollmentNotice.peek()).toBeTruthy();
});

test("a link's creator records the device that confirms it, and nothing else", async () => {
  vi.mocked(keyStore.host).mockResolvedValue({
    identityKey: stoa.statement.identitySpki,
    keys: {},
  });
  vi.spyOn(api, "storeAccessInvite").mockResolvedValue({
    inviteId: stoa.inviteId,
    code: "ABCDE-FGHJK",
    expiresAt: "2026-12-31",
    url: "https://example.test/pair/ABCDE-FGHJK",
  });
  const created = await createKeyInvitation(deviceId, "device", [daemonId]);
  const secret = await importRootKey(fromBase64url(new URL(created.url).hash.slice(1)));
  const sealed = vi.mocked(api.storeAccessInvite).mock.calls[0]?.[0].ring ?? "";
  const ring = (await openRing(await ringKey(secret), fromBase64url(sealed))) as {
    from: { deviceId: string; encryptionKey: string; link: string };
  };
  expect(ring.from).toMatchObject({ deviceId, encryptionKey: stoa.envelope.recipientSpki });
  const { link } = ring.from;
  expect(siblingStore.links.has(link)).toBe(true);

  const joiner = await otherDevice("00000000-0000-7000-8000-00000000000d");
  const stranger = await otherDevice("00000000-0000-7000-8000-00000000000e");
  const confirm = async (device: typeof joiner, key: CryptoKey) =>
    JSON.stringify({
      link,
      encryptionKey: device.encryptionKey,
      mac: await siblingLinkMac(key, {
        link,
        creator: deviceId,
        creatorKey: stoa.envelope.recipientSpki,
        joiner: device.deviceId,
        joinerKey: device.encryptionKey,
      }),
    });
  const forged = await importRootKey(new Uint8Array(32).fill(9));
  vi.spyOn(api, "deviceMessages").mockResolvedValue({
    messages: [
      // Without the link's secret, a device the Server added confirms nothing.
      {
        id: crypto.randomUUID(),
        from: stranger.deviceId,
        kind: "link",
        body: await confirm(stranger, await siblingKey(forged)),
      },
      {
        id: crypto.randomUUID(),
        from: joiner.deviceId,
        kind: "link",
        body: await confirm(joiner, await siblingKey(secret)),
      },
    ],
  });
  const acknowledge = vi.spyOn(api, "acknowledgeDeviceMessage").mockResolvedValue(undefined);
  await resumeEnrollmentWork(deviceId);
  expect([...siblingStore.siblings.values()]).toEqual([
    { deviceId: joiner.deviceId, encryptionKey: joiner.encryptionKey },
  ]);
  expect(siblingStore.links.size).toBe(0);
  expect(acknowledge).toHaveBeenCalledTimes(2);
});

test("a gained Host goes to every sibling but the one it came from, sealed for each", async () => {
  vi.mocked(keyStore.host).mockResolvedValue({
    identityKey: stoa.statement.identitySpki,
    keys: {},
  });
  const first = await otherDevice("00000000-0000-7000-8000-00000000000a");
  const source = await otherDevice("00000000-0000-7000-8000-00000000000b");
  for (const sibling of [first, source])
    siblingStore.siblings.set(sibling.deviceId, {
      deviceId: sibling.deviceId,
      encryptionKey: sibling.encryptionKey,
    });
  siblingStore.shares.set(daemonId, { daemonId, except: source.deviceId });
  const send = vi.spyOn(api, "sendDeviceMessage").mockResolvedValue(undefined);
  await resumeEnrollmentWork(deviceId);
  expect(send).toHaveBeenCalledOnce();
  const [delivery] = send.mock.calls[0] ?? [];
  expect(delivery).toMatchObject({ to: first.deviceId, kind: "ring", daemonId });
  // Only that sibling's private key opens it, and it carries the Host as an Add a device ring.
  const opened = await siblingRing(
    first.pair.privateKey,
    { deviceId, encryptionKey: stoa.envelope.recipientSpki },
    first.deviceId,
    delivery?.body ?? "",
  );
  expect(await openRing(opened.ringKey, fromBase64url(opened.sealed))).toMatchObject({
    hosts: [{ daemonId, keys: [{ key: stoa.value.hostKey }] }],
  });
  await expect(
    siblingRing(
      source.pair.privateKey,
      { deviceId, encryptionKey: stoa.envelope.recipientSpki },
      source.deviceId,
      delivery?.body ?? "",
    ).then(({ ringKey, sealed }) => openRing(ringKey, fromBase64url(sealed))),
  ).rejects.toThrow();
  expect(siblingStore.shares.size).toBe(0);
  expect(siblingStore.sends.size).toBe(0);

  // A Host the person no longer has is refused, but the sibling stays.
  siblingStore.shares.set(daemonId, { daemonId, except: null });
  send.mockRejectedValueOnce(new ApiError("Forbidden", 403, { code: "forbidden" }));
  send.mockRejectedValueOnce(new ApiError("Forbidden", 403, { code: "forbidden" }));
  await resumeEnrollmentWork(deviceId);
  expect(siblingStore.siblings.size).toBe(2);
  expect(siblingStore.sends.size).toBe(0);

  // A sibling the Server no longer counts as one of the person's devices is forgotten.
  siblingStore.shares.set(daemonId, { daemonId, except: null });
  send.mockRejectedValue(new ApiError("Not found", 404, { code: "not_found" }));
  await resumeEnrollmentWork(deviceId);
  expect(siblingStore.siblings.size).toBe(0);
  expect(siblingStore.sends.size).toBe(0);
});

test("a delivery is taken only from a sibling and then handled like an Add a device ring", async () => {
  const sibling = await otherDevice("00000000-0000-7000-8000-00000000000a");
  const stranger = await otherDevice("00000000-0000-7000-8000-00000000000e");
  siblingStore.siblings.set(sibling.deviceId, {
    deviceId: sibling.deviceId,
    encryptionKey: sibling.encryptionKey,
  });
  const own = { deviceId, encryptionKey: stoa.envelope.recipientSpki };
  const ring = { v: 1, hosts: [ringHost] };
  const fromSibling = crypto.randomUUID();
  vi.spyOn(api, "deviceMessages").mockResolvedValue({
    messages: [
      {
        id: crypto.randomUUID(),
        from: stranger.deviceId,
        kind: "ring",
        daemonId,
        body: await sealSiblingRing(stranger.pair.privateKey, own, stranger.deviceId, ring),
      },
      {
        id: fromSibling,
        from: sibling.deviceId,
        kind: "ring",
        daemonId,
        body: await sealSiblingRing(sibling.pair.privateKey, own, sibling.deviceId, ring),
      },
    ],
  });
  const acknowledge = vi.spyOn(api, "acknowledgeDeviceMessage").mockResolvedValue(undefined);
  const upload = vi.spyOn(api, "uploadSelfEnvelope").mockResolvedValue(undefined);
  const introduce = vi.spyOn(api, "sendHostDelivery").mockResolvedValue(undefined);
  // An earlier generation's pin, kept after leaving the Host, is no active key: the Host's
  // announcement still makes this device look.
  invalidateRelayHostKey(daemonId);
  vi.mocked(keyStore.host).mockResolvedValue({
    identityKey: stoa.statement.identitySpki,
    keys: {},
  });
  await resumeEnrollmentWork(deviceId, daemonId);
  expect(acknowledge).toHaveBeenCalledTimes(2);
  expect(upload).toHaveBeenCalledOnce();
  expect(introduce).toHaveBeenCalledOnce();
  expect(keyStore.finishRingHost).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ id: fromSibling, from: sibling.deviceId }),
    // What the delivery brought, which the old pin lacked, passes on to this device's siblings.
    expect.objectContaining({ daemonId, gained: true }),
  );
  expect(keyStore.reserveRing).toHaveBeenCalledOnce();
});

test("a device that lost its private key drops its session and never makes a replacement key", async () => {
  const enrolled = { ...device, encryptionKey: stoa.envelope.recipientSpki };
  vi.mocked(keyStore.device).mockResolvedValue(undefined);
  vi.spyOn(api, "authStatus").mockResolvedValue({ authenticated: true, device: enrolled });
  const forget = vi.spyOn(api, "forgetDeviceSession").mockResolvedValue({ authenticated: false });
  const clear = vi.spyOn(keyStore, "clear").mockImplementation(async (token) => token);
  expect(await loadDeviceSession()).toEqual({ status: { authenticated: false }, keyLost: true });
  expect(forget).toHaveBeenCalledOnce();
  expect(clear).toHaveBeenCalledOnce();
  expect(keyStore.putDevice).not.toHaveBeenCalled();
});

async function pendingFixture(delivered: boolean) {
  const pending: PendingPair = {
    code: "ABCDE-FGHJK",
    expiresAt: Date.now() + 60_000,
    daemonId,
    hello: {
      intentId: crypto.randomUUID(),
      inviteId: stoa.inviteId,
      deviceId,
      encryptionKey: stoa.envelope.recipientSpki,
      nonceD: stoa.pair.deviceNonce,
      macD: stoa.pair.macD,
    },
    confirmKey: await confirmKey(await importRootKey(fromBase64url(stoa.pair.secret))),
    delivered,
  };
  vi.mocked(keyStore.pending).mockResolvedValue(pending);
  return pending;
}

function acceptFixture() {
  const { state: _state, envelopeSource: _source, ...generation } = generationView;
  return {
    inviteId: stoa.inviteId,
    deviceId,
    identityKey: stoa.statement.identitySpki,
    removalRevision: "0",
    nonceH: stoa.pair.hostNonce,
    macH: stoa.pair.macH,
    generations: [{ ...generation, envelope: stoa.envelope.sealed }],
  };
}

test("offline pairing resends exactly the unacknowledged hello after restarting", async () => {
  const pending = await pendingFixture(false);
  const send = vi
    .spyOn(api, "sendPairHello")
    .mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValue(undefined);
  const result = vi.spyOn(api, "pairResult").mockResolvedValue(null);
  await expect(finishPendingPair(daemonId, deviceId)).rejects.toThrow("response lost");
  expect(keyStore.putPending).not.toHaveBeenCalled();
  expect(result).not.toHaveBeenCalled();
  expect(await finishPendingPair(daemonId, deviceId)).toBe(false);
  expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
  expect(keyStore.putPending).toHaveBeenCalledWith(
    expect.anything(),
    { ...pending, delivered: true },
    pending.hello.intentId,
  );
  result.mockResolvedValueOnce(acceptFixture());
  await expect(finishPendingPair(daemonId, deviceId)).resolves.toBe(true);
  expect(keyStore.completePair).toHaveBeenCalledOnce();
});

test("approving a new Host from its link is kept until answered, then confirms this device", async () => {
  const secret = fromBase64url(stoa.pair.secret);
  const approve = vi
    .spyOn(api, "approveInstall")
    .mockRejectedValueOnce(new Error("answer lost"))
    .mockImplementation(async (_code, link) => ({
      pairing: { inviteId: link?.inviteId ?? "", daemonId },
    }));
  let approval: PendingApproval | undefined;
  vi.spyOn(keyStore, "approvals").mockImplementation(async () => (approval ? [approval] : []));
  vi.spyOn(keyStore, "reserveApproval").mockImplementation(async (_token, candidate) => {
    approval ??= candidate;
    return approval;
  });
  let kept: PendingPair | undefined;
  vi.spyOn(keyStore, "completeApproval").mockImplementation(async (token, _code, pending) => {
    kept = pending;
    approval = undefined;
    vi.mocked(keyStore.pending).mockResolvedValue(pending);
    vi.mocked(keyStore.pendingPairs).mockResolvedValue([pending]);
    return token;
  });
  const send = vi
    .spyOn(api, "sendPairHello")
    .mockRejectedValueOnce(new ApiError("unavailable", 503, { code: "unavailable" }))
    .mockImplementation(async (_host, _invite, hello) => {
      // The hello is durable before it leaves, so a lost answer resends exactly it.
      expect(kept?.hello).toEqual(hello);
    });
  vi.spyOn(api, "pairResult").mockResolvedValue(null);

  // The approval committed but its answer was lost: it stays, and is asked for again.
  await expect(approveHostFromLink(deviceId, "ABCD-EFGH", secret)).rejects.toThrow("answer lost");
  const inviteId = approval?.inviteId;
  expect(inviteId).toBeTruthy();
  // The recovered pairing's hello is sent in the same pass, and a failed send is retried.
  await expect(resumeEnrollmentWork(deviceId)).rejects.toThrow("unavailable");
  await resumeEnrollmentWork(deviceId);
  const root = await importRootKey(secret);
  expect(approve.mock.calls).toEqual([
    ["ABCD-EFGH", { redeemProof: base64url(await redeemProof(root)), inviteId }],
    ["ABCD-EFGH", { redeemProof: base64url(await redeemProof(root)), inviteId }],
  ]);
  expect(approval).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(2);
  const hello = send.mock.calls[1]?.[2];
  expect(hello).toMatchObject({ inviteId, deviceId, encryptionKey: stoa.envelope.recipientSpki });
  // The Host's Daemon, holding the link's confirmation key, accepts exactly this device's key.
  const verified = await verifyDevice(
    await confirmKey(root),
    {
      inviteId: inviteId ?? "",
      daemonId,
      deviceId,
      devicePoint: fromBase64url(stoa.envelope.recipientPoint),
      deviceNonce: fromBase64url(hello?.nonceD ?? ""),
    },
    fromBase64url(hello?.macD ?? ""),
  );
  expect(verified).toBe(true);
});

test("redeem restart recovers the durable intent and creates a durable pending hello before sending", async () => {
  let intent: RedeemIntent | undefined;
  vi.mocked(keyStore.putRedemption).mockImplementation(async (token, _device, value) => {
    intent = value;
    return token;
  });
  vi.spyOn(keyStore, "redemption").mockImplementation(async () => intent);
  const redeem = vi
    .spyOn(api, "redeemAccess")
    .mockRejectedValueOnce(new Error("lost redeem response"))
    .mockResolvedValue({
      deviceId,
      daemonIds: [daemonId],
      pairing: { inviteId: stoa.inviteId, daemonId },
    });
  vi.mocked(keyStore.saveRedeemedDevice).mockImplementation(
    async (_token, _device, _replace, pending) => {
      vi.mocked(keyStore.pending).mockResolvedValue(pending);
      intent = undefined;
      return true;
    },
  );
  vi.spyOn(api, "sendPairHello").mockImplementation(async (_host, _invite, hello) => {
    expect((await keyStore.pending(deviceId, daemonId))?.hello).toEqual(hello);
  });
  vi.spyOn(api, "pairResult").mockResolvedValue(null);
  await expect(
    redeemKeyInvitation(deviceId, "ABCDE-FGHJK", fromBase64url(stoa.pair.secret), "test", true),
  ).rejects.toThrow("lost redeem response");
  await resumeKeyInvitation();
  expect(redeem.mock.calls[0]).toEqual(redeem.mock.calls[1]);
  expect(keyStore.saveRedeemedDevice).toHaveBeenCalledOnce();
});

test("a build reload or a second invitation cannot discard a redemption awaiting acknowledgment", async () => {
  let intent: RedeemIntent | undefined;
  vi.spyOn(keyStore, "redemption").mockImplementation(async () => intent);
  vi.mocked(keyStore.putRedemption).mockImplementation(async (token, _device, value) => {
    intent = value;
    return token;
  });
  vi.mocked(keyStore.saveRedeemedDevice).mockImplementation(async () => {
    intent = undefined;
    return true;
  });
  const redeem = vi
    .spyOn(api, "redeemAccess")
    .mockRejectedValueOnce(new Error("response lost"))
    .mockRejectedValueOnce(new ApiError("reload required", 409, { code: "reload_required" }))
    .mockResolvedValue({ deviceId, daemonIds: [] });
  const secret = fromBase64url(stoa.pair.secret);
  await expect(redeemKeyInvitation(deviceId, "ABCDE-FGHJK", secret, "Test", true)).rejects.toThrow(
    "response lost",
  );
  await expect(resumeKeyInvitation()).rejects.toThrow("reload required");
  expect(keyStore.removeRedemption).not.toHaveBeenCalled();
  await redeemKeyInvitation(deviceId, "ABCDE-FGHJM", secret, "Test", true);
  expect(redeem.mock.calls.slice(0, 3)).toEqual(Array(3).fill(redeem.mock.calls[0]));
  expect(redeem.mock.calls[3]?.[0].intentId).not.toEqual(redeem.mock.calls[0]?.[0].intentId);
  expect(redeem.mock.calls[3]?.[0].code).toBe("ABCDE-FGHJM");
});

test("a valid delayed accept without an active generation stays pending and asks for a fresh answer", async () => {
  await pendingFixture(true);
  const accept = acceptFixture();
  vi.spyOn(api, "pairResult").mockResolvedValue(accept);
  const send = vi.spyOn(api, "sendPairHello").mockResolvedValue(undefined);
  const retiring = { ...view, generations: [{ ...generationView, state: "retiring" as const }] };
  vi.mocked(api.hostKeyView).mockResolvedValue(retiring);
  expect(await finishPendingPair(daemonId, device.id)).toBe(false);
  expect(keyStore.completePair).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledWith(
    daemonId,
    accept.inviteId,
    expect.objectContaining({ refreshAfter: accept.nonceH }),
  );
});

test.each(["macH", "signature", "commitment"] as const)(
  "an invalid %s in a real pair confirmation leaves the prior pin, Host keys and pending intact",
  async (field) => {
    const pending = await pendingFixture(true);
    const saved = {
      identityKey: "existing-pin",
      keys: {
        1: { key: await importRootKey(new Uint8Array(32)), commitment: "existing-commitment" },
      },
    };
    vi.mocked(keyStore.host).mockResolvedValue(saved);
    const accept = acceptFixture();
    const supplied = accept.generations[0];
    if (!supplied) throw new Error("Missing generation fixture");
    if (field === "macH") accept.macH = base64url(new Uint8Array(32));
    if (field === "signature") supplied.signature = base64url(new Uint8Array(64));
    if (field === "commitment") {
      const forged = base64url(
        await sealEnvelope(
          pair.publicKey,
          envelopeInfo(daemonId, generation, deviceId),
          new Uint8Array(32),
        ),
      );
      supplied.envelope = forged;
      accept.macH = base64url(
        await macHost(
          pending.confirmKey,
          {
            daemonId,
            deviceId,
            inviteId: pending.hello.inviteId,
            devicePoint: fromBase64url(stoa.envelope.recipientPoint),
            deviceNonce: fromBase64url(pending.hello.nonceD),
          },
          {
            hostNonce: fromBase64url(accept.nonceH),
            identityPoint: fromBase64url(stoa.statement.identityPoint),
            generations: [{ g: generation, envelope: fromBase64url(forged) }],
          },
        ),
      );
    }
    vi.spyOn(api, "pairResult").mockResolvedValue(accept);
    await expect(finishPendingPair(daemonId, device.id)).rejects.toThrow();
    expect(keyStore.putHost).not.toHaveBeenCalled();
    expect(keyStore.completePair).not.toHaveBeenCalled();
    expect(keyStore.removePending).toHaveBeenCalledWith(
      expect.anything(),
      deviceId,
      daemonId,
      expect.anything(),
    );
    expect(enrollmentNotice.peek()).toContain("초대 확인");
    expect(await keyStore.host(deviceId, daemonId)).toBe(saved);
  },
);

test.each(["redeem", "ring preparation", "envelope", "introduction", "local commit"] as const)(
  "ring work survives loss at %s and repeats only operations without a durable acknowledgment",
  async (failure) => {
    let intent: RedeemIntent | undefined;
    vi.mocked(keyStore.putRedemption).mockImplementation(async (token, _device, value) => {
      intent = value;
      return token;
    });
    vi.spyOn(keyStore, "redemption").mockImplementation(async () => intent);
    const save = vi.mocked(keyStore.saveRedeemedDevice).getMockImplementation();
    vi.mocked(keyStore.saveRedeemedDevice).mockImplementation(async (...args) => {
      await save?.(...args);
      intent = undefined;
      return true;
    });
    const redeem = vi.spyOn(api, "redeemAccess").mockResolvedValue({
      deviceId,
      daemonIds: [daemonId],
      ring: base64url(await invitationRing()),
    });
    const upload = vi.spyOn(api, "uploadSelfEnvelope").mockResolvedValue(undefined);
    const introduce = vi.spyOn(api, "sendHostDelivery").mockResolvedValue(undefined);
    const finish = vi.mocked(keyStore.finishRingHost);
    const lost = new Error("response lost");
    if (failure === "redeem") redeem.mockRejectedValueOnce(lost);
    if (failure === "ring preparation") vi.mocked(api.hostKeyView).mockRejectedValueOnce(lost);
    if (failure === "envelope") upload.mockRejectedValueOnce(lost);
    if (failure === "introduction") introduce.mockRejectedValueOnce(lost);
    if (failure === "local commit") finish.mockRejectedValueOnce(lost);
    const initial = redeemKeyInvitation(
      deviceId,
      "ABCDE-FGHJK",
      fromBase64url(stoa.pair.secret),
      "Test device",
      true,
    );
    if (failure === "redeem") {
      await expect(initial).rejects.toThrow("response lost");
      await resumeKeyInvitation();
      expect(redeem.mock.calls[0]).toEqual(redeem.mock.calls[1]);
    } else {
      await initial;
      expect(rings.size).toBe(1);
      await resumeEnrollmentWork(deviceId);
    }
    expect(rings.size).toBe(0);
    expect(upload).toHaveBeenCalledTimes(failure === "envelope" ? 2 : 1);
    expect(introduce).toHaveBeenCalledTimes(
      failure === "introduction" || failure === "local commit" ? 2 : 1,
    );
    if (upload.mock.calls.length > 1) expect(upload.mock.calls[0]).toEqual(upload.mock.calls[1]);
    if (introduce.mock.calls.length > 1)
      expect(introduce.mock.calls[0]).toEqual(introduce.mock.calls[1]);
    expect(keyStore.putHost).toHaveBeenCalledOnce();
  },
);

test("a ring invitation skips an unverifiable Host and includes the usable Host key", async () => {
  const other = "00000000-0000-4000-8000-000000000001";
  const pin = { identityKey: stoa.statement.identitySpki, keys: {} };
  vi.mocked(keyStore.host).mockResolvedValue(pin);
  vi.spyOn(api, "authStatus").mockResolvedValue({ authenticated: true, device });
  // The valid envelope and statement are for daemonId, so they cannot validate for other.
  const invite = vi.spyOn(api, "storeAccessInvite").mockResolvedValue({
    inviteId: stoa.inviteId,
    code: "ABCDE-FGHJK",
    expiresAt: "2026-12-31",
    url: "https://example.test/pair/ABCDE-FGHJK",
  });
  const personal = crypto.getRandomValues(new Uint8Array(32));
  const registered = await keyStore.device(deviceId);
  if (!registered) throw new Error("Fixture key missing");
  vi.mocked(keyStore.draftEnvelope).mockResolvedValue(
    base64url(
      await sealEnvelope(registered.pair.publicKey, label(`personal-drafts/${deviceId}`), personal),
    ),
  );
  const created = await createKeyInvitation(deviceId, "device", [other, daemonId]);
  expect(created.skippedHostIds).toEqual([other]);
  const encryptedRing = invite.mock.calls[0]?.[0].ring;
  expect(encryptedRing).toBeTruthy();
  const secret = await importRootKey(fromBase64url(new URL(created.url).hash.slice(1)));
  expect(await openRing(await ringKey(secret), fromBase64url(encryptedRing ?? ""))).toMatchObject({
    drafts: base64url(personal),
    hosts: [{ daemonId, keys: [{ key: stoa.value.hostKey }] }],
  });
});

test("late unauthenticated status cannot clear a newer store checkpoint", async () => {
  let resolveStatus!: (status: { authenticated: boolean }) => void;
  vi.mocked(api.authStatus)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    )
    .mockResolvedValue({
      authenticated: true,
      device: { ...device, encryptionKey: stoa.envelope.recipientSpki },
    });
  vi.mocked(keyStore.checkpoint)
    .mockResolvedValueOnce(snapshot(null, 1))
    .mockResolvedValue(snapshot(deviceId, 2));
  vi.mocked(keyStore.clearAfterObservation).mockResolvedValueOnce(false);
  const pending = loadDeviceSession();
  await vi.waitFor(() => expect(resolveStatus).toBeDefined());
  resolveStatus({ authenticated: false });
  expect((await pending).status.device?.id).toBe(deviceId);
  expect(keyStore.clearAfterObservation).toHaveBeenCalledExactlyOnceWith({
    device: null,
    revision: 1,
  });
});

test("a queued logout cannot clear the key store after the device has changed", async () => {
  vi.mocked(api.authStatus).mockResolvedValue({
    authenticated: true,
    device: { ...device, id: "different" },
  });
  const logout = vi.spyOn(api, "logout").mockResolvedValue({ authenticated: false });
  const clear = vi.spyOn(keyStore, "clear").mockImplementation(async (token) => token);
  const beforeLogout = vi.fn(async () => {});
  const signedOut = vi.fn();
  await expect(signOutDevice(deviceId, beforeLogout, signedOut)).resolves.toBe(false);
  expect(logout).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
  expect(beforeLogout).not.toHaveBeenCalled();
  expect(signedOut).not.toHaveBeenCalled();
});

test("an inaccessible pending pairing ends without blocking another Host's hello", async () => {
  const revokedId = "00000000-0000-4000-8000-0000000000dd";
  const valid = await pendingFixture(false);
  const revoked = { ...valid, daemonId: revokedId };
  vi.mocked(keyStore.pendingPairs).mockResolvedValue([revoked, valid]);
  vi.mocked(keyStore.pending).mockImplementation(async (_device, id) =>
    id === revokedId ? revoked : valid,
  );
  const send = vi.spyOn(api, "sendPairHello").mockImplementation(async (id) => {
    if (id === revokedId) throw new ApiError("no access", 403);
  });
  vi.spyOn(api, "pairResult").mockResolvedValue(null);
  await resumeEnrollmentWork(deviceId);
  expect(send.mock.calls.map(([id]) => id)).toEqual([revokedId, daemonId]);
  expect(keyStore.removePending).toHaveBeenCalledWith(
    expect.anything(),
    deviceId,
    revokedId,
    expect.anything(),
  );
  expect(keyStore.putPending).toHaveBeenCalledWith(
    expect.anything(),
    { ...valid, delivered: true },
    valid.hello.intentId,
  );
});

test("a revoked or unverifiable Host and a failed ring do not starve other registration units", async () => {
  const denied = "00000000-0000-4000-8000-0000000000dd";
  const badProof = "00000000-0000-4000-8000-0000000000bb";
  const idle = "00000000-0000-4000-8000-0000000000ee";
  const secret = await importRootKey(fromBase64url(stoa.pair.secret));
  const key = await ringKey(secret);
  const valid = {
    daemonId,
    identityKey: stoa.statement.identitySpki,
    keys: [
      {
        g: generation,
        key: stoa.value.hostKey,
        statement: stoa.statement.bytes,
        signature: stoa.statement.signature,
      },
    ],
  };
  for (const [id, hosts] of [
    ["transient", [{ ...valid, daemonId: idle }]],
    ["mixed", [{ ...valid, daemonId: denied }, { ...valid, daemonId: badProof }, valid]],
    ["next", [valid]],
  ] as const) {
    rings.set(id, {
      expiresAt: Date.now() + 60_000,
      id,
      deviceId,
      daemonIds: [denied, daemonId, badProof, idle],
      ringKey: key,
      sealed: base64url(await sealRing(key, { v: 1, hosts })),
    });
  }
  vi.mocked(api.hostKeyView).mockImplementation(async (id) => {
    if (id === denied) throw new ApiError("scope lost", 403);
    if (id === idle) throw new Error("offline");
    return view;
  });
  const upload = vi.spyOn(api, "uploadSelfEnvelope").mockResolvedValue(undefined);
  const introduce = vi.spyOn(api, "sendHostDelivery").mockResolvedValue(undefined);
  await expect(resumeEnrollmentWork(deviceId)).rejects.toThrow("offline");
  expect(
    [...rings.values()].map(({ id, units }) => ({
      id,
      units: units?.map(({ index, work }) => ({ index, daemon: work?.daemonId })),
    })),
  ).toEqual([{ id: "transient", units: [{ index: 0, daemon: undefined }] }]);
  expect(upload.mock.calls.map(([id]) => id)).toEqual([daemonId, daemonId]);
  expect(introduce.mock.calls.map(([id]) => id)).toEqual([daemonId, daemonId]);
});

test.each(["issuance", "delivery"] as const)(
  "a Host invitation can recover its original link after losing the %s acknowledgment",
  async (lostAt) => {
    const key = await importRootKey(fromBase64url(stoa.value.hostKey));
    vi.mocked(keyStore.host).mockResolvedValue({
      identityKey: stoa.statement.identitySpki,
      keys: { [generation]: { key, commitment: stoa.value.commitment } },
    });
    const issue = vi.spyOn(api, "storeAccessInvite").mockImplementation(async ({ intentId }) => {
      expect(inviteDeliveries.get(intentId ?? "")?.seed.extractable).toBe(false);
      return {
        inviteId: intentId ?? "",
        code: "ABCDE-FGHJK",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        url: "https://example.test/pair/ABCDE-FGHJK",
      };
    });
    const send = vi.spyOn(api, "sendHostDelivery").mockResolvedValue(undefined);
    if (lostAt === "issuance") issue.mockRejectedValueOnce(new ApiError("lost", 503));
    else send.mockRejectedValueOnce(new Error("lost"));
    await expect(createKeyInvitation(deviceId, "daemon", [daemonId])).rejects.toThrow("lost");
    expect(inviteDeliveries.size).toBe(1);
    await resumeEnrollmentWork(deviceId);
    expect(inviteDeliveries.size).toBe(1);
    const result = await createKeyInvitation(deviceId, "daemon", [daemonId]);
    expect(inviteDeliveries.size).toBe(1);
    await result.presented?.();
    expect(inviteDeliveries.size).toBe(0);
    expect(result.url).toMatch(/^https:\/\/example.test\/pair\/ABCDE-FGHJK#[A-Za-z0-9_-]{43}$/);
    expect(result.inviteId).toEqual(issue.mock.calls[0]?.[0].intentId);
    if (lostAt === "issuance") expect(issue.mock.calls[0]).toEqual(issue.mock.calls[1]);
    if (lostAt === "delivery") expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
  },
);

test("sync cannot adopt a pair envelope after rejecting macH", async () => {
  await pendingFixture(true);
  const accept = acceptFixture();
  accept.macH = base64url(new Uint8Array(32));
  vi.spyOn(api, "pairResult").mockResolvedValue(accept);
  vi.mocked(api.hostKeyView).mockResolvedValue(view);
  vi.mocked(keyStore.removePending).mockImplementation(async () => {
    vi.mocked(keyStore.pending).mockResolvedValue(undefined);
  });
  await expect(finishPendingPair(daemonId, deviceId)).rejects.toThrow("검증");
  expect(await syncHostKeys(daemonId, device)).toBe("missing");
  expect(keyStore.putHost).not.toHaveBeenCalled();
  expect(keyStore.completePair).not.toHaveBeenCalled();
});

test("an acknowledged hello waits for a Host event and ends on rejection", async () => {
  await pendingFixture(true);
  const result = vi.spyOn(api, "pairResult").mockResolvedValueOnce(null);
  const send = vi.spyOn(api, "sendPairHello").mockResolvedValue(undefined);
  expect(await finishPendingPair(daemonId, deviceId)).toBe(false);
  expect(send).not.toHaveBeenCalled();
  result.mockRejectedValueOnce(new ApiError("lookup failed", 503));
  await expect(finishPendingPair(daemonId, deviceId)).rejects.toThrow("lookup failed");
  expect(keyStore.removePending).not.toHaveBeenCalled();
  result.mockRejectedValueOnce(new ApiError("rejected", 410));
  await expect(finishPendingPair(daemonId, deviceId)).rejects.toThrow("rejected");
  expect(keyStore.removePending).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    deviceId,
    daemonId,
    expect.any(String),
  );
  expect(enrollmentNotice.peek()).toContain("새 초대");
});

test.each([undefined, "other-device"])(
  "a receipt for an unavailable session (%s) ends and leaves the next invitation usable",
  async (other) => {
    let intent: RedeemIntent | undefined;
    vi.spyOn(keyStore, "redemption").mockImplementation(async () => intent);
    vi.mocked(keyStore.putRedemption).mockImplementation(async (token, _device, value) => {
      intent = value;
      return token;
    });
    vi.mocked(keyStore.removeRedemption).mockImplementation(async () => {
      intent = undefined;
    });
    const redeem = vi
      .spyOn(api, "redeemAccess")
      .mockRejectedValueOnce(new Error("lost"))
      .mockResolvedValue({ deviceId, daemonIds: [] });
    const secret = fromBase64url(stoa.pair.secret);
    await expect(
      redeemKeyInvitation(deviceId, "ABCDE-FGHJK", secret, "Test", false),
    ).rejects.toThrow("lost");
    vi.mocked(api.authStatus).mockResolvedValueOnce({
      authenticated: Boolean(other),
      device: other ? { ...device, id: other } : undefined,
    });
    await resumeKeyInvitation();
    expect(enrollmentNotice.peek()).toBe(redeemedElsewhereMessage);
    expect(intent).toBeUndefined();
    await redeemKeyInvitation(deviceId, "ABCDE-FGHJM", secret, "Test", true);
    expect(redeem.mock.calls[2]?.[0].code).toBe("ABCDE-FGHJM");
    expect(redeem.mock.calls[2]?.[0].intentId).not.toBe(redeem.mock.calls[0]?.[0].intentId);
  },
);

test("an expired device session ends the old redeem intent and accepts a fresh invitation", async () => {
  vi.stubGlobal("window", { clearTimeout });
  let intent: RedeemIntent | undefined;
  vi.mocked(keyStore.redemption).mockImplementation(async () => intent);
  vi.mocked(keyStore.putRedemption).mockImplementation(async (token, _scope, value) => {
    intent = value;
    return token;
  });
  vi.mocked(keyStore.removeRedemption).mockImplementation(async () => {
    intent = undefined;
  });
  const oldResponse = new Response(JSON.stringify({ code: "device_changed" }), { status: 409 });
  const send = vi
    .fn<(path: string, request: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(oldResponse)
    .mockResolvedValueOnce(new Response(JSON.stringify({ deviceId, daemonIds: [] })));
  vi.stubGlobal("fetch", send);
  const secret = fromBase64url(stoa.pair.secret);
  await expect(
    redeemKeyInvitation(deviceId, "ABCDE-FGHJK", secret, "Test", true),
  ).rejects.toMatchObject({ status: 503 });
  const oldIntent = intent?.request.intentId;
  await resumeKeyInvitation();
  expect(keyStore.removeRedemption).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    deviceId,
    oldIntent,
  );
  expect(enrollmentNotice.peek()).toContain("새 초대");
  vi.mocked(keyStore.currentDeviceId).mockResolvedValue(undefined);
  vi.mocked(api.authStatus).mockResolvedValueOnce({ authenticated: false });
  await redeemKeyInvitation(null, "ABCDE-FGHJM", secret, "Test", true);
  const fresh = send.mock.calls[2]?.[1];
  expect(new Headers(fresh?.headers).get("X-Stoa-Device")).toBe("none");
  expect(JSON.parse(String(fresh?.body))).toMatchObject({ code: "ABCDE-FGHJM" });
  expect(JSON.parse(String(fresh?.body)).intentId).not.toBe(oldIntent);
});

test("expiring a redeem or pair intent removes its journal and reports a new invitation", async () => {
  let intent: RedeemIntent | undefined;
  vi.spyOn(keyStore, "redemption").mockImplementation(async () => intent);
  vi.mocked(keyStore.putRedemption).mockImplementation(async (token, _device, value) => {
    intent = { ...value, expiresAt: 0 };
    return token;
  });
  vi.spyOn(api, "redeemAccess").mockRejectedValueOnce(new Error("offline"));
  await expect(
    redeemKeyInvitation(deviceId, "ABCDE-FGHJK", fromBase64url(stoa.pair.secret), "Test", false),
  ).rejects.toThrow("offline");
  await resumeKeyInvitation();
  expect(keyStore.removeRedemption).toHaveBeenCalledOnce();
  expect(enrollmentNotice.peek()).toContain("만료");
  const pending = await pendingFixture(true);
  vi.mocked(keyStore.pending).mockResolvedValue({ ...pending, expiresAt: 0 });
  const result = vi.spyOn(api, "pairResult");
  await expect(finishPendingPair(daemonId, deviceId)).rejects.toThrow("새 초대");
  expect(result).not.toHaveBeenCalled();
  expect(keyStore.removePending).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    deviceId,
    daemonId,
    expect.any(String),
  );
});

test.each(["self envelope", "introduction"] as const)(
  "a permanent %s rejection ends that ring Host and keeps its notice across navigation",
  async (step) => {
    vi.spyOn(keyStore, "redemption").mockResolvedValue(undefined);
    vi.spyOn(api, "redeemAccess").mockResolvedValue({
      deviceId,
      daemonIds: [daemonId],
      ring: base64url(await invitationRing()),
    });
    const upload = vi.spyOn(api, "uploadSelfEnvelope").mockResolvedValue(undefined);
    const send = vi.spyOn(api, "sendHostDelivery").mockResolvedValue(undefined);
    if (step === "self envelope") upload.mockRejectedValueOnce(new ApiError("scope lost", 403));
    else send.mockRejectedValueOnce(new ApiError("stale", 409, { code: "key_generation_stale" }));
    await redeemKeyInvitation(
      deviceId,
      "ABCDE-FGHJK",
      fromBase64url(stoa.pair.secret),
      "Test",
      true,
    );
    expect(rings.size).toBe(0);
    expect(keyStore.finishRingHost).not.toHaveBeenCalled();
    const message = enrollmentNotice.peek();
    expect(message).toContain("일부 Host");
    const values = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      setItem: (key: string, value: string) => values.set(key, value),
      getItem: (key: string) => values.get(key) ?? null,
      removeItem: (key: string) => values.delete(key),
    });
    preserveEnrollmentNotice();
    enrollmentNotice.set(null);
    restoreEnrollmentNotice();
    expect(enrollmentNotice.peek()).toBe(message);
    expect(values.size).toBe(0);
  },
);

test("an expired Host issuance ends without preventing a new link", async () => {
  const key = await importRootKey(fromBase64url(stoa.value.hostKey));
  vi.mocked(keyStore.host).mockResolvedValue({
    identityKey: stoa.statement.identitySpki,
    keys: { [generation]: { key, commitment: stoa.value.commitment } },
  });
  const issue = vi.spyOn(api, "storeAccessInvite").mockImplementation(async ({ intentId }) => ({
    inviteId: intentId ?? "",
    code: "ABCDE-FGHJK",
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    url: "https://example.test/pair/ABCDE-FGHJK",
  }));
  issue.mockRejectedValueOnce(new Error("offline"));
  vi.spyOn(api, "sendHostDelivery").mockResolvedValue(undefined);
  await expect(createKeyInvitation(deviceId, "daemon", [daemonId])).rejects.toThrow("offline");
  for (const pending of inviteDeliveries.values()) pending.expiresAt = 0;
  await resumeEnrollmentWork(deviceId);
  expect(inviteDeliveries.size).toBe(0);
  expect(enrollmentNotice.peek()).toContain("새 초대");
  const next = await createKeyInvitation(deviceId, "daemon", [daemonId]);
  expect(next.inviteId).not.toEqual(issue.mock.calls[0]?.[0].intentId);
});

test("a registration page can recover only the pending pairing for its invitation and device", async () => {
  const pending = await pendingFixture(true);
  vi.mocked(keyStore.pendingPairs).mockResolvedValue([pending]);
  expect(await resumeRegistrationScreen(pending.code, deviceId)).toBe(daemonId);
  await expect(resumeRegistrationScreen(pending.code, "other-device")).rejects.toThrow(
    "등록된 기기가 바뀌었습니다",
  );
  expect(await resumeRegistrationScreen("ABCDE-FGHJM", deviceId)).toBeUndefined();
});

test("an old tab cannot access or remove a new device's registration work", async () => {
  const nextDevice = { ...device, id: "new-device" };
  vi.mocked(api.authStatus).mockResolvedValue({ authenticated: true, device: nextDevice });
  await expect(syncHostKeys(daemonId, device)).rejects.toThrow("등록된 기기가 바뀌었습니다");
  await expect(finishPendingPair(daemonId, device.id)).rejects.toThrow(
    "등록된 기기가 바뀌었습니다",
  );
  await resumeEnrollmentWork(device.id);
  await expect(createKeyInvitation(device.id, "daemon", [daemonId])).rejects.toThrow(
    "등록된 기기가 바뀌었습니다",
  );
  expect(keyStore.pending).not.toHaveBeenCalled();
  expect(keyStore.removePending).not.toHaveBeenCalled();
  expect(keyStore.pendingRings).not.toHaveBeenCalledWith(nextDevice.id);
  expect(keyStore.pendingHostInvitations).not.toHaveBeenCalledWith(nextDevice.id);
});

test.each([false, true])(
  "a changed share request starts a new intent even if revocation fails (%s)",
  async (revocationUnavailable) => {
    const root = await importRootKey(fromBase64url(stoa.value.hostKey));
    vi.mocked(keyStore.host).mockResolvedValue({
      identityKey: stoa.statement.identitySpki,
      keys: { [generation]: { key: root, commitment: stoa.value.commitment } },
    });
    let saved: ShareIssuance | undefined;
    vi.spyOn(keyStore, "shareIssuance").mockImplementation(async () => saved);
    vi.spyOn(keyStore, "reserveShareIssuance").mockImplementation(
      async (token, _device, _pane, work) => {
        const superseded = saved;
        saved = work;
        return { work, superseded, token };
      },
    );
    vi.spyOn(keyStore, "putShareIssuance").mockImplementation(
      async (token, _device, _pane, work) => {
        saved = work;
        return token;
      },
    );
    vi.spyOn(keyStore, "removeShareIssuance").mockImplementation(
      async (_token, _device, _pane, intent) => {
        if (saved?.issue.intentId === intent) saved = undefined;
      },
    );

    const createdAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const create = vi.spyOn(api, "storePaneShare").mockImplementation(async (paneId, issue) => ({
      share: {
        id: issue.intentId,
        paneId,
        mode: issue.mode,
        guests: [],
        createdAt,
        expiresAt,
        hint: "fixture",
      },
      url: "https://stoa.example/s/fixture",
    }));
    const revoke = vi.spyOn(api, "revokePaneShare").mockImplementation(async () => {
      // Host admission can need the device storage lock while cancellation is in flight.
      await navigator.locks.request(DEVICE_KEY_DATABASE, async () => {
        await api.hostKeyView(daemonId);
      });
    });
    if (revocationUnavailable) revoke.mockRejectedValueOnce(new ApiError("offline", 503));
    vi.spyOn(api, "sendHostDelivery").mockResolvedValue(undefined);

    const write = await issueShare(daemonId, stoa.paneId, { mode: "write", lifetime: "day" });
    const read = await issueShare(daemonId, stoa.paneId, { mode: "read", lifetime: "hour" });
    expect(revoke).toHaveBeenCalledExactlyOnceWith(write.share.id);
    expect(read.share.id).not.toBe(write.share.id);
    expect(read.share.mode).toBe("read");
    expect(create).toHaveBeenLastCalledWith(
      stoa.paneId,
      expect.objectContaining({
        mode: "read",
        lifetime: "hour",
        intentId: read.share.id,
      }),
    );
    await write.presented();
    expect(saved?.issue.intentId).toBe(read.share.id);
    await read.presented();
    expect(saved).toBeUndefined();
  },
);

test("idle enrollment with no durable work sends no Server requests", async () => {
  vi.mocked(api.authStatus).mockClear();
  vi.mocked(api.hostKeyView).mockClear();
  await resumeEnrollmentWork(deviceId);
  expect(api.authStatus).not.toHaveBeenCalled();
  expect(api.hostKeyView).not.toHaveBeenCalled();
});

test("an app's notification key goes to its Hosts again when the app's language changes", async () => {
  const put = vi
    .spyOn(keyStore, "putNotificationInstallation")
    .mockImplementation(async (token) => token);
  const installation = { installationId: "app", notificationKey: "key", completed: [daemonId] };
  // The tests read Korean.
  vi.mocked(keyStore.notificationInstallations).mockResolvedValue([
    { ...installation, language: "ko" },
  ]);
  await publishNotificationKey("app", "key");
  expect(put).not.toHaveBeenCalled();
  vi.mocked(keyStore.notificationInstallations).mockResolvedValue([
    { ...installation, language: "en" },
  ]);
  await publishNotificationKey("app", "key");
  expect(put).toHaveBeenLastCalledWith(expect.anything(), deviceId, {
    ...installation,
    language: "ko",
    completed: [],
  });
});

test("draft key rotation authenticates remaining recipients and keeps the old generation readable", async () => {
  let wrapped = "";
  vi.mocked(keyStore.draftEnvelope).mockImplementation(async () => wrapped);
  vi.spyOn(keyStore, "putDraftEnvelope").mockImplementation(async (token, _id, envelope) => {
    wrapped = envelope;
    return token;
  });
  const first = base64url(crypto.getRandomValues(new Uint8Array(32)));
  await storeDraftSecret(snapshot(), deviceId, first);
  const original = wrapped;
  let rotating = false;
  let change: { next: string; history: string; members: { envelope: string }[] } | undefined;
  const endpoint = vi.spyOn(api, "draftEnrollment").mockImplementation(async (_id, body) => {
    const req = body as { commitment: string; proof: string; rotation?: typeof change };
    if (req.rotation) change = req.rotation;
    if (change)
      return {
        commitment: change.next,
        history: change.history,
        envelope: change.members[0]?.envelope,
      };
    return {
      commitment: req.commitment,
      members: rotating
        ? [{ id: deviceId, key: stoa.envelope.recipientSpki, proof: req.proof }]
        : [],
    };
  });
  const prior = await draftKeys(deviceId);
  if (!prior) throw new Error("No key");
  rotating = true;
  const active = await draftKeys(deviceId);
  expect(active?.commitment).not.toBe(prior.commitment);
  expect(active?.historical.has(prior.commitment)).toBe(true);
  wrapped = original;
  expect((await draftKeys(deviceId))?.commitment).toBe(active?.commitment);
  expect(JSON.stringify(endpoint.mock.calls)).not.toContain(first);
});

test("first use pairs existing verified siblings automatically without trusting a server-supplied device", async () => {
  const peer = await otherDevice("00000000-0000-7000-8000-00000000000d");
  const sender = { deviceId, encryptionKey: stoa.envelope.recipientSpki };
  siblingStore.siblings.set(peer.deviceId, {
    deviceId: peer.deviceId,
    encryptionKey: peer.encryptionKey,
  });
  const [owner, concurrent] = await Promise.all([draftKeys(deviceId), draftKeys(deviceId)]);
  expect(concurrent.commitment).toBe(owner.commitment);
  expect(api.draftEnrollment).toHaveBeenCalledOnce();
  const original = await draftSecret(deviceId);
  const sent = vi.mocked(api.draftEnrollment).mock.calls[0]?.[1] as {
    offers: { to: string; sealed: string }[];
  };
  expect(sent.offers).toHaveLength(1);
  expect(sent.offers[0]?.to).toBe(peer.deviceId);
  if (!original || !sent.offers[0]) throw new Error("missing draft offer");
  expect(JSON.stringify(sent)).not.toContain(base64url(original));
  const offer = { from: deviceId, sealed: sent.offers[0].sealed };
  // The recipient has an independent device key and no draft key.
  siblingStore.siblings.clear();
  let wrapped: string | undefined;
  vi.mocked(keyStore.device).mockResolvedValue(peer);
  vi.mocked(keyStore.currentDeviceId).mockResolvedValue(peer.deviceId);
  vi.mocked(keyStore.draftEnvelope).mockImplementation(async () => wrapped);
  vi.mocked(keyStore.putDraftEnvelope).mockImplementation(async (token, _id, value) => {
    wrapped = value;
    return token;
  });
  vi.mocked(api.draftEnrollment).mockImplementation(async (_id, body) => {
    const { commitment } = body as { commitment: string };
    return commitment === owner.commitment ? { commitment } : { pair: true, offers: [offer] };
  });
  await expect(draftKeys(peer.deviceId)).rejects.toBeInstanceOf(PairRequired);
  expect(await draftSecret(peer.deviceId)).not.toEqual(original);
  siblingStore.siblings.set(deviceId, sender);
  expect((await draftKeys(peer.deviceId)).commitment).toBe(owner.commitment);
  expect(await draftSecret(peer.deviceId)).toEqual(original);
});
