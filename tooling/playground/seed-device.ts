// The disposable seed device uses the same proof, key confirmation and invitation formats as Web.
import { base64url, exactLength, fromBase64url } from "../../apps/web/src/e2e/bytes";
import {
  deriveBytes,
  importRootKey,
  label,
  randomSalt,
  sha256,
} from "../../apps/web/src/e2e/crypto";
import { envelopeInfo, generateDeviceKey, openEnvelope } from "../../apps/web/src/e2e/hpke";
import {
  confirmKey,
  generationStatement,
  importIdentity,
  macDevice,
  redeemProof,
  ringKey,
  sealRing,
  verifyGeneration,
  verifyHost,
} from "../../apps/web/src/e2e/identity";
import { commitment, sealValue } from "../../apps/web/src/e2e/values";
import { PROTOCOL_MAJOR } from "../../apps/web/src/generated/protocol";
import type {
  AccessInvite,
  AccessInviteKind,
  AccessRedeemResult,
  HostKeyView,
  PairAccept,
} from "../../apps/web/src/generated/v3-http-api.schema";
import type { PlaygroundInvite } from "./invite";

export async function seedDevice(
  serverUrl: string,
  origin: string,
  daemonId: string,
  invitation: PlaygroundInvite,
) {
  let cookie = "";
  let expectedDevice = "none";
  async function request(path: string, body?: unknown): Promise<Response> {
    const response = await fetch(new URL(path, serverUrl), {
      method: body === undefined ? "GET" : "POST",
      headers: {
        origin,
        "x-stoa-protocol": String(PROTOCOL_MAJOR),
        "x-stoa-device": expectedDevice,
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`Playground seed ${path}: ${response.status}`);
    return response;
  }

  const secret = await importRootKey(
    exactLength(fromBase64url(new URL(invitation.url).hash.slice(1)), 32),
  );
  const deviceKeys = await generateDeviceKey();
  const encryptionKey = base64url(
    new Uint8Array(await crypto.subtle.exportKey("spki", deviceKeys.publicKey)),
  );
  const devicePoint = new Uint8Array(await crypto.subtle.exportKey("raw", deviceKeys.publicKey));
  const response = await request("/api/access/redeem", {
    code: invitation.code,
    intentId: base64url(crypto.getRandomValues(new Uint8Array(32))),
    deviceName: "Playground Seed",
    personName: "Playground",
    remember: true,
    encryptionKey,
    redeemProof: base64url(await redeemProof(secret)),
  });
  const session = response.headers.getSetCookie()[0]?.split(";", 1)[0];
  if (!session) throw new Error("Playground seed did not receive a device session");
  cookie = session;
  const { deviceId, pairing } = (await response.json()) as AccessRedeemResult;
  expectedDevice = deviceId;
  if (pairing?.daemonId !== daemonId) throw new Error("Playground invitation is for another Host");
  const { inviteId } = pairing;
  const path = `/api/daemons/${daemonId}`;
  const pairPath = `${path}/pairings/${inviteId}`;
  const confirmation = await confirmKey(secret);
  const deviceNonce = randomSalt();
  const transcript = { daemonId, inviteId, deviceId, deviceNonce, devicePoint };
  await request(pairPath, {
    intentId: crypto.randomUUID(),
    inviteId,
    deviceId,
    encryptionKey,
    nonceD: base64url(deviceNonce),
    macD: base64url(await macDevice(confirmation, transcript)),
  });
  let accept: PairAccept | null = null;
  const timeout = Date.now() + 15_000;
  while (!accept && Date.now() < timeout) {
    accept = (await (await request(pairPath)).json()) as PairAccept | null;
    if (!accept) await Bun.sleep(100);
  }
  if (!accept || accept.inviteId !== inviteId || accept.deviceId !== deviceId) {
    throw new Error("Playground Host did not confirm the seed device");
  }
  const identity = await importIdentity(fromBase64url(accept.identityKey));
  const identityPoint = new Uint8Array(await crypto.subtle.exportKey("raw", identity));
  const host = {
    identityPoint,
    hostNonce: fromBase64url(accept.nonceH),
    generations: accept.generations.map(({ g, envelope }) => ({
      g,
      envelope: fromBase64url(envelope),
    })),
  };
  if (!(await verifyHost(confirmation, transcript, host, fromBase64url(accept.macH)))) {
    throw new Error("Playground Host did not prove the seed invitation");
  }
  const view = (await (await request(`${path}/key-generations`)).json()) as HostKeyView;
  const active = view.generations.find((g) => g.state === "active");
  const received = accept.generations.find(
    (g) => g.g === active?.g && g.signature === active?.signature,
  );
  if (view.identityKey !== accept.identityKey || !received)
    throw new Error("Playground Host key is unavailable");
  const { g } = received;
  const statement = generationStatement(
    daemonId,
    g,
    BigInt(received.removalRevision),
    received.previousActive,
    fromBase64url(received.commitment),
  );
  const rawKey = await openEnvelope(
    deviceKeys,
    envelopeInfo(daemonId, g, deviceId),
    fromBase64url(received.envelope),
  );
  const key = await importRootKey(rawKey);
  if (
    !(await verifyGeneration(identity, statement, fromBase64url(received.signature))) ||
    base64url(await commitment(key, daemonId, g)) !== received.commitment
  ) {
    throw new Error("Playground Host key does not match its signed statement");
  }

  return {
    cookie,
    hostKey: { root: key, daemonId, generation: g },
    async invite(kind: AccessInviteKind): Promise<PlaygroundInvite> {
      const rawSecret = crypto.getRandomValues(new Uint8Array(32));
      const inviteSecret = await importRootKey(rawSecret);
      const verifier = base64url(await sha256(await redeemProof(inviteSecret)));
      const extra =
        kind === "device"
          ? {
              ringHostIds: [daemonId],
              ring: base64url(
                await sealRing(await ringKey(inviteSecret), {
                  v: 1,
                  hosts: [
                    {
                      daemonId,
                      identityKey: accept.identityKey,
                      keys: [
                        {
                          g,
                          key: base64url(rawKey),
                          statement: base64url(statement),
                          signature: received.signature,
                        },
                      ],
                    },
                  ],
                }),
              ),
            }
          : {
              daemonId,
              intentId: crypto.randomUUID(),
              issueToken: base64url(crypto.getRandomValues(new Uint8Array(32))),
            };
      const created = (await (
        await request("/api/access/invites", { kind, verifier, ...extra })
      ).json()) as AccessInvite;
      if (kind === "daemon") {
        const confirm = await deriveBytes(inviteSecret, new Uint8Array(), label("pair/confirm"));
        const sealed = await sealValue(key, daemonId, g, "rpc.inviteKey", {
          inviteId: created.inviteId,
          confirmKey: base64url(confirm),
        });
        await request(`${path}/deliveries`, { intentId: crypto.randomUUID(), sealed });
      }
      const url = new URL(created.url);
      url.hash = base64url(rawSecret);
      return { code: created.code, url: url.toString(), expiresAt: created.expiresAt };
    },
  };
}
