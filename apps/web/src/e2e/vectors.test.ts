import { afterEach, expect, test, vi } from "vitest";

import placementNames from "../../../daemon/src/e2e/placement-names.json";
import vectors from "../../../daemon/src/e2e/vectors.json";
import type { Pane } from "../generated/v3-server-message.schema";
import { type Bytes, base64url, concat, ctx, fromBase64url, u32, u64, utf8, uuid } from "./bytes";
import { deriveBytes, importRootKey, label, sha256 } from "./crypto";
import {
  envelopeInfo,
  generateDeviceKey,
  hpkeOpen,
  hpkeSeal,
  importDevicePublicKey,
  openEnvelope,
  sealEnvelope,
} from "./hpke";
import {
  confirmKey,
  generationStatement,
  importIdentity,
  macDevice,
  macHost,
  openRing,
  redeemProof,
  ringKey,
  sealRing,
  verifyDevice,
  verifyGeneration,
  verifyHost,
} from "./identity";
import { defaultTabName, defaultWorkspaceName } from "./placement-names";
import {
  agentAad,
  openRecord,
  type StreamContext,
  sealRecord,
  shareKey,
  streamKey,
  streamOpener,
  streamSealer,
} from "./stream";
import { commitment, openValue, sealedTag, sealValue } from "./values";

const fixture = vectors.stoa;
const { daemonId, generation, value, envelope, keyShareId, paneId, attachmentId } = fixture;
const bytes = fromBase64url;

afterEach(() => vi.restoreAllMocks());

async function keyPair(scalar: Bytes, point: Bytes): Promise<CryptoKeyPair> {
  const algorithm = { name: "ECDH", namedCurve: "P-256" };
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: base64url(point.subarray(1, 33)),
    y: base64url(point.subarray(33)),
    d: base64url(scalar),
  };
  const privateKey = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["deriveBits"]);
  const publicKey = await crypto.subtle.importKey("raw", point, algorithm, true, []);
  return { privateKey, publicKey };
}

function fixedSalt(salt: string) {
  vi.spyOn(crypto, "getRandomValues").mockReturnValueOnce(bytes(salt));
}

test.each([false, true])("checks canonical base64url with fallback=%s", (fallback) => {
  if (fallback)
    vi.stubGlobal(
      "Uint8Array",
      class extends Uint8Array {
        static fromBase64 = undefined;
      },
    );
  try {
    expect(Array.from(fromBase64url(""))).toEqual([]);
    expect(Array.from(fromBase64url("_w"))).toEqual([255]);
    expect(Array.from(fromBase64url("Zm8"))).toEqual([102, 111]);
    for (const invalid of ["A", "Zh", "Zm9", "_x", "_w=", "_w\n", "+w", "Áw"]) {
      expect(() => fromBase64url(invalid)).toThrow(TypeError);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

test("matches the Daemon context, sealed values, tags and commitment", async () => {
  const root = await importRootKey(bytes(value.hostKey));
  const host = uuid(daemonId);
  const g = u32(generation);
  const input = [label("value"), host, g, utf8(value.purpose)];
  expect(root.extractable).toBe(false);
  expect(base64url(ctx(...input))).toBe(fixture.ctx);
  expect(base64url(await deriveBytes(root, bytes(value.salt), ...input))).toBe(value.valueKey);
  expect(base64url(await deriveBytes(root, host, label("tag"), g))).toBe(value.tagKey);
  expect(base64url(await commitment(root, daemonId, generation))).toBe(value.commitment);

  fixedSalt(value.salt);
  expect(await sealValue(root, daemonId, generation, value.purpose, value.plain)).toBe(
    value.sealed,
  );
  expect(await openValue(root, daemonId, generation, value.purpose, value.sealed)).toEqual(
    value.plain,
  );
  await expect(
    openValue(root, daemonId, generation, "workspace.name", value.sealed),
  ).rejects.toThrow();
  const changed = value.sealed.replace(value.purpose, "workspace.name");
  await expect(openValue(root, daemonId, generation, "workspace.name", changed)).rejects.toThrow();
  expect(
    await sealedTag(root, daemonId, generation, "tag.session", utf8("codex"), utf8("session-123")),
  ).toBe(value.tag);
});

test("matches the Daemon Host-key envelope", async () => {
  const receiver = await keyPair(bytes(envelope.recipientScalar), bytes(envelope.recipientPoint));
  const sender = await keyPair(bytes(envelope.ephemeralScalar), bytes(envelope.ephemeralPoint));
  const info = envelopeInfo(daemonId, generation, fixture.deviceId);
  expect(base64url(info)).toBe(envelope.info);
  expect((await generateDeviceKey()).privateKey.extractable).toBe(false);
  const recipient = await importDevicePublicKey(bytes(envelope.recipientSpki));
  vi.spyOn(crypto.subtle, "generateKey").mockResolvedValueOnce(sender);
  expect(base64url(await sealEnvelope(recipient, info, bytes(value.hostKey)))).toBe(
    envelope.sealed,
  );
  expect(base64url(await openEnvelope(receiver, info, bytes(envelope.sealed)))).toBe(value.hostKey);
});

test("matches the RFC 9180 base mode P-256/HKDF-SHA256/AES-256-GCM vector", async () => {
  const rfc = vectors.rfc9180;
  const hex = (value: string): Bytes =>
    Uint8Array.from(value.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  const recipient = await keyPair(hex(rfc.skRm), hex(rfc.pkRm));
  const sender = await keyPair(hex(rfc.skEm), hex(rfc.pkEm));
  const wrapped = concat(hex(rfc.enc), hex(rfc.ct));
  vi.spyOn(crypto.subtle, "generateKey").mockResolvedValueOnce(sender);
  expect(await hpkeSeal(recipient.publicKey, hex(rfc.info), hex(rfc.aad), hex(rfc.pt))).toEqual(
    wrapped,
  );
  expect(await hpkeOpen(recipient, hex(rfc.info), hex(rfc.aad), wrapped)).toEqual(hex(rfc.pt));
  await expect(hpkeOpen(recipient, hex(rfc.info), utf8("another aad"), wrapped)).rejects.toThrow();
});

test("verifies the Daemon's generation statement and invitation proofs", async () => {
  const { pair, statement, inviteId, deviceId, previousActive, removalRevision } = fixture;
  const identity = await importIdentity(bytes(statement.identitySpki));
  const content = generationStatement(
    daemonId,
    generation,
    BigInt(removalRevision),
    previousActive,
    bytes(value.commitment),
  );
  expect(base64url(content)).toBe(statement.bytes);
  expect(await verifyGeneration(identity, content, bytes(statement.signature))).toBe(true);
  expect(await verifyGeneration(identity, utf8("other"), bytes(statement.signature))).toBe(false);

  const secret = await importRootKey(bytes(pair.secret));
  const proof = await redeemProof(secret);
  expect(base64url(proof)).toBe(pair.redeemProof);
  expect(base64url(await sha256(proof))).toBe(pair.redeemVerifier);
  expect(base64url(await deriveBytes(secret, new Uint8Array(), label("pair/confirm")))).toBe(
    pair.confirmKey,
  );
  expect(base64url(await deriveBytes(secret, new Uint8Array(), label("pair/ring")))).toBe(
    pair.ringKey,
  );
  const confirm = await confirmKey(secret);
  const device = {
    inviteId,
    deviceId,
    daemonId,
    devicePoint: bytes(envelope.recipientPoint),
    deviceNonce: bytes(pair.deviceNonce),
  };
  const host = {
    hostNonce: bytes(pair.hostNonce),
    identityPoint: bytes(statement.identityPoint),
    generations: [{ g: generation, envelope: bytes(envelope.sealed) }],
  };
  expect(base64url(await macDevice(confirm, device))).toBe(pair.macD);
  expect(base64url(await macHost(confirm, device, host))).toBe(pair.macH);
  expect(await verifyDevice(confirm, device, bytes(pair.macD))).toBe(true);
  expect(await verifyHost(confirm, device, host, bytes(pair.macH))).toBe(true);
  expect(
    await verifyHost(confirm, device, { ...host, hostNonce: new Uint8Array(16) }, bytes(pair.macH)),
  ).toBe(false);

  const ring = await ringKey(secret);
  expect(base64url(await sealRing(ring, value.plain))).toBe(pair.ring);
  expect(await openRing(ring, bytes(pair.ring))).toEqual(value.plain);
});

test("matches authenticated Terminal and guest Agent stream frames", async () => {
  const { stream } = fixture;
  const root = await importRootKey(bytes(value.hostKey));
  const shareSecret = await importRootKey(bytes(stream.shareSecret));
  const share = await shareKey(shareSecret, keyShareId);
  expect(await deriveBytes(shareSecret, uuid(keyShareId), label("share"))).toEqual(
    bytes(stream.shareKey),
  );
  const terminal: StreamContext = {
    kind: "terminal",
    paneId,
    attachmentId,
    keyRef: { kind: "host", daemonId, generation },
    clientSalt: bytes(stream.clientSalt),
    hostSalt: bytes(stream.hostSalt),
  };
  const terminalAad = bytes(stream.terminalAad);
  const terminalKey = await streamKey(root, terminal, "down");
  const sealTerminal = streamSealer(terminalKey);
  const openTerminal = streamOpener(terminalKey);
  for (const [index, expected] of stream.terminalFrames.entries()) {
    const line = utf8(`line ${index + 1}\n`);
    const sealed = await sealTerminal(terminalAad, line);
    expect(base64url(sealed)).toBe(expected);
    expect(await openTerminal(terminalAad, sealed)).toEqual(line);
    if (index === 1) await expect(openTerminal(terminalAad, sealed)).rejects.toThrow();
  }
  const differentAttach = await streamKey(
    root,
    { ...terminal, hostSalt: new Uint8Array(16) },
    "down",
  );
  await expect(
    streamOpener(differentAttach)(terminalAad, bytes(stream.terminalFrames[0] ?? "")),
  ).rejects.toThrow();

  const agent: StreamContext = {
    ...terminal,
    kind: "agent",
    keyRef: { kind: "share", keyShareId },
  };
  const aad = agentAad(paneId, attachmentId, "command");
  expect(base64url(aad)).toBe(stream.agentAad);
  const key = await streamKey(share, agent, "up");
  const plain = utf8(JSON.stringify(value.plain));
  const sealed = await streamSealer(key)(aad, plain);
  expect(base64url(sealed)).toBe(stream.agentFrame);
  expect(await streamOpener(key)(aad, sealed)).toEqual(plain);
  await expect(
    streamOpener(key)(agentAad(paneId, attachmentId, "detach"), sealed),
  ).rejects.toThrow();
});

test("matches the Daemon record and uses a fresh salt on repeat reads", async () => {
  const { record, sessionId } = fixture;
  const root = await importRootKey(bytes(record.root));
  const metadata = { sessionId, index: BigInt(record.index), plainSize: BigInt(record.plainSize) };
  const plain = utf8(JSON.stringify(value.plain));
  const derived = await deriveBytes(
    root,
    bytes(record.salt),
    label("record"),
    uuid(sessionId),
    u64(metadata.index),
    u64(metadata.plainSize),
  );
  expect(base64url(derived)).toBe(record.key);
  fixedSalt(record.salt);
  expect(base64url(await sealRecord(root, metadata, plain))).toBe(record.sealed);
  expect(await openRecord(root, metadata, bytes(record.sealed))).toEqual(plain);
  const fresh = await sealRecord(root, metadata, plain);
  expect(base64url(fresh.subarray(0, 16))).not.toBe(record.salt);
  expect(await openRecord(root, metadata, fresh)).toEqual(plain);
});

test("stored Pane values round-trip without exposing provider identifiers or working paths", async () => {
  const { openPaneContent, sealPaneContent } = await import("./stored-state");
  const { importRootKey } = await import("./crypto");
  const root = await importRootKey(new Uint8Array(32).fill(7));
  const writer = { root, daemonId, generation };
  const subagent = {
    type: "subagentProjection" as const,
    parentPaneId: paneId,
    provider: "provider-storage-canary",
    providerSubagentId: "subagent-storage-canary",
  };
  const work = {
    type: "work" as const,
    sourcePaneId: paneId,
    provider: "provider-storage-canary",
    cwd: "/tmp/directory-storage-canary",
    target: {
      kind: "file",
      path: "canary.md",
      contents: "large-target-storage-canary".repeat(16384),
    },
  };
  const rootJob = {
    type: "rootAgent" as const,
    provider: "claude",
    providerSessionId: "session-storage-canary",
    origin: { type: "job" as const, jobId: "job-storage-canary", jobName: "Daily storage-canary" },
  };
  const rootAgent = {
    type: "rootAgent" as const,
    provider: "codex",
    providerSessionId: "session-agent-storage-canary",
    origin: { type: "agent" as const, paneId },
  };
  const rootAssistant = {
    type: "rootAgent" as const,
    provider: "codex",
    providerSessionId: null,
    origin: { type: "assistant" as const },
  };
  const keys = (g: number) => (g === generation ? root : undefined);
  for (const pane of [subagent, work, rootJob, rootAgent, rootAssistant]) {
    const stored = await sealPaneContent(writer, pane);
    expect(JSON.stringify(stored)).not.toContain("storage-canary");
    await expect(openPaneContent(daemonId, keys, stored)).resolves.toEqual(pane);
  }
  const sealed = await sealPaneContent(writer, subagent);
  const newParent = "cfd7189d-403b-4dc4-9af2-9f5dbd30be5f";
  const restored = await sealPaneContent(writer, { ...subagent, parentPaneId: newParent }, paneId);
  expect(restored.subagentTag).toEqual(sealed.subagentTag);
});

test("incomplete Work targets fail at the client before sealing", async () => {
  const { openPaneContent, sealPaneContent } = await import("./stored-state");
  const { importRootKey } = await import("./crypto");
  const root = await importRootKey(new Uint8Array(32).fill(7));
  const writer = { root, daemonId, generation };
  const work = { type: "work" as const, sourcePaneId: paneId, provider: "codex", cwd: "/repo" };
  for (const target of [
    {},
    { kind: "file" },
    { kind: "file", path: "x", lineStart: 0 },
    { kind: "files", path: "" },
    { kind: "draft", draftId: "id" },
    { kind: "draft", draftId: "", attachments: [] },
    { kind: "draft", draftId: "id", attachments: [], setup: { provider: "codex" } },
    { kind: "draft", draftId: "id", attachments: [], placement: "other" },
  ]) {
    await expect(sealPaneContent(writer, { ...work, target })).rejects.toThrow("작업 화면");
  }
  await expect(
    sealPaneContent(writer, { ...work, cwd: "", target: { kind: "files" } }),
  ).rejects.toThrow("디렉터리");
  const good = { ...work, target: { kind: "file", path: "README.md", lineStart: 1 } };
  const sealed = await sealPaneContent(writer, good);
  await expect(openPaneContent(daemonId, () => root, sealed)).resolves.toEqual(good);
  for (const badOrigin of [
    { type: "unknown" },
    { type: "job", jobId: "" },
    { type: "job", jobId: "j1", jobName: "" },
    { type: "agent", paneId: "" },
  ]) {
    await expect(
      sealPaneContent(writer, {
        type: "rootAgent",
        provider: "codex",
        providerSessionId: null,
        origin: badOrigin as never,
      }),
    ).rejects.toThrow();
  }
});

test("unnamed Fork projections use the Fork label for the Workspace and its first Tab", async () => {
  const { api } = await import("../api");
  const { openBootstrap } = await import("./stored-state");
  const auth = vi.spyOn(api, "authStatus").mockResolvedValue({
    authenticated: true,
    device: {
      id: "fixture-device",
      name: "Fixture",
      kind: "device",
      createdAt: "",
      lastActiveAt: "",
      current: true,
      own: true,
    },
  });
  try {
    const stored = {
      sequence: 0,
      workspaceIndex: { workspaceIds: ["fork"], revision: 0 },
      daemons: [{ id: daemonId, revision: 0, status: "online" as const }],
      workspaces: [
        { id: "fork", daemonId, forked: true, name: null, revision: 0, tabIds: ["tab"] },
      ],
      tabs: [
        {
          id: "tab",
          workspaceId: "fork",
          forked: true,
          name: null,
          revision: 0,
          panes: {
            [paneId]: { id: paneId, content: { structure: { type: "terminal" as const } } },
          },
          layout: { type: "leaf" as const, paneId },
        },
      ],
    };
    const projection = await openBootstrap(stored);
    expect(projection.workspaces[0]?.name).toBe("Fork");
    expect(projection.tabs[0]?.name).toBe("Fork");
    const ordinary = await openBootstrap({
      ...stored,
      workspaces: stored.workspaces.map((workspace) => ({ ...workspace, forked: false })),
      tabs: stored.tabs.map((tab) => ({ ...tab, forked: false })),
    });
    expect(ordinary.workspaces[0]?.name).toBe("Workspace 1");
    expect(ordinary.tabs[0]?.name).toBe("Terminal");
    expect(ordinary.unopenedHosts).toBeUndefined();
    // A Host paired a moment ago is listed before its key arrives: its name waits for the read
    // after the key, so it counts among the Hosts to read again.
    const paired = "01900000-0000-7000-8000-0000000000aa";
    const early = await openBootstrap({
      ...stored,
      daemons: [
        ...stored.daemons,
        { id: paired, revision: 0, status: "online" as const, profile: "e1.1.host.profile.AAAA" },
      ],
    });
    expect(early.daemons.find((host) => host.id === paired)?.name).toBe("이름 없는 Host");
    expect(early.unopenedHosts).toEqual([paired]);
  } finally {
    auth.mockRestore();
  }
});

test("the Web and Daemon use the same placement label vectors", () => {
  for (const entry of placementNames) {
    const pane = entry.first ? { id: "first", content: entry.first as Pane["content"] } : undefined;
    expect(defaultWorkspaceName(entry.forked, entry.position)).toBe(entry.workspace);
    expect(defaultTabName(entry.forked, pane)).toBe(entry.tab);
  }
});
