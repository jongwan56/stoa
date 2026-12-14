import { expect, test, vi } from "vitest";
import { agentStream } from "./agent-stream";
import { base64url, fromBase64url, utf8 } from "./bytes";
import { importRootKey, randomSalt } from "./crypto";
import { agentAad, streamKey, streamOpener, streamSealer } from "./stream";

const paneId = "00000000-0000-4000-8000-000000000001";
const attachmentId = "00000000-0000-4000-8000-000000000002";
const daemonId = "00000000-0000-4000-8000-000000000003";
const address = { paneId, attachmentId };

test("Agent delays commands until keyed and closes on a replayed keyed reply", async () => {
  const keyRef = { kind: "host", daemonId, generation: 1 } as const;
  const root = await importRootKey(new Uint8Array(32));
  const writes: Record<string, string>[] = [];
  const received = vi.fn();
  const failed = vi.fn();
  const client = agentStream(
    paneId,
    attachmentId,
    async () => ({ keyRef, root }),
    (text) => {
      writes.push(JSON.parse(text));
    },
    received,
    failed,
  );
  const attach = { type: "attach", ...address, afterSequence: 7 };
  const command = {
    type: "providerAction",
    ...address,
    sequence: 1,
    operationId: paneId,
    action: { type: "provider", method: "history", args: [] },
  };
  client.send(JSON.stringify(attach));
  client.send(JSON.stringify(command));
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]).not.toHaveProperty("afterSequence");
  const salt = fromBase64url(writes[0]?.clientSalt ?? "");
  const agree = async (hostSalt: Uint8Array<ArrayBuffer>) => {
    client.frame(JSON.stringify({ type: "keyed", ...address, hostSalt: base64url(hostSalt) }));
    const context = { ...address, kind: "agent" as const, keyRef, clientSalt: salt, hostSalt };
    return {
      open: streamOpener(await streamKey(root, context, "up")),
      seal: streamSealer(await streamKey(root, context, "down")),
    };
  };
  const hostSalt = randomSalt();
  const first = await agree(hostSalt);
  await vi.waitFor(() => expect(writes).toHaveLength(3));
  for (const [index, value] of [attach, command].entries()) {
    const cipher = fromBase64url(writes[index + 1]?.sealed ?? "");
    const clear = await first.open(agentAad(paneId, attachmentId, "command"), cipher);
    expect(JSON.parse(new TextDecoder().decode(clear))).toEqual(value);
  }
  expect(writes[2]).toHaveProperty("sequence", "1");
  const output = { type: "sessionNamed", ...address, name: "My title" };
  const sealed = await first.seal(
    agentAad(paneId, attachmentId, output.type),
    utf8(JSON.stringify(output)),
  );
  client.frame(JSON.stringify({ ...address, type: output.type, sealed: base64url(sealed) }));
  await vi.waitFor(() => expect(received).toHaveBeenCalledWith(output));
  client.frame(JSON.stringify({ type: "keyed", ...address, hostSalt: base64url(hostSalt) }));
  client.frame(JSON.stringify({ ...address, type: output.type, sealed: base64url(sealed) }));
  await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
  client.send(JSON.stringify(command));
  expect(received).toHaveBeenCalledOnce();
  expect(writes).toHaveLength(3);
});

test("a fork guest opens its snapshot and subsequent Provider and ItemUpsert on one stream", async () => {
  const keyRef = { kind: "share", keyShareId: daemonId } as const;
  const root = await importRootKey(new Uint8Array(32).fill(3));
  const written = vi.fn<(value: string) => void>();
  const received = vi.fn<Parameters<typeof agentStream>[4]>();
  const failed = vi.fn();
  const client = agentStream(
    paneId,
    attachmentId,
    async () => ({ keyRef, root }),
    written,
    received,
    failed,
  );
  client.send(JSON.stringify({ type: "attach", ...address, afterSequence: 0 }));
  await vi.waitFor(() => expect(written).toHaveBeenCalledOnce());
  const offered = JSON.parse(written.mock.calls[0]?.[0] ?? "");
  expect(offered.g).toBeUndefined();
  const hostSalt = randomSalt();
  client.frame(JSON.stringify({ type: "keyed", ...address, hostSalt: base64url(hostSalt) }));
  const context = {
    ...address,
    kind: "agent" as const,
    keyRef,
    clientSalt: fromBase64url(offered.clientSalt),
    hostSalt,
  };
  const seal = streamSealer(await streamKey(root, context, "down"));
  const events = [
    { ...address, type: "snapshot", snapshot: { streamEpoch: daemonId, runtimeSequence: 1 } },
    {
      ...address,
      type: "provider",
      streamEpoch: daemonId,
      runtimeSequence: 2,
      envelope: { text: "preview" },
    },
    {
      ...address,
      type: "itemUpsert",
      streamEpoch: daemonId,
      runtimeSequence: 3,
      item: { text: "answer" },
    },
  ];
  for (const event of events) {
    const sealed = await seal(
      agentAad(paneId, attachmentId, event.type),
      utf8(JSON.stringify(event)),
    );
    client.frame(JSON.stringify({ ...address, type: event.type, sealed: base64url(sealed) }));
  }
  await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(3));
  expect(received.mock.calls.map(([event]) => event)).toEqual(events);
  expect(failed).not.toHaveBeenCalled();
});
