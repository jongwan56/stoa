import { text } from "@stoa/agent-core/i18n/text";
import type { FileVersion } from "@stoa/agent-protocol/pane-wire";
import { type Accessor, computed, effect, onCleanup, signal } from "@stoa/view/reactive";
import { fileNameOfPath, previewAttachmentId } from "./attachment-source";
import type { StoaDaemonClient } from "./client";
import {
  FileHandle,
  type FileKind,
  type FileObservation,
  type FileTarget,
  type HostFiles,
} from "./file-handle";
import * as stored from "./pane-attachments";
import type { PaneModel } from "./pane-model";

/** What the Host can do with a Pane's files, from its features. */
export type HostFileAbilities = {
  /** It watches and saves workspace files. */
  edits: boolean;
  /** It also saves bytes that are not text. */
  savesBytes: boolean;
};

const CANNOT_EDIT = "Update the host to edit files.";
const CANNOT_SAVE_BYTES = "Update the host to write binary files.";

/** Base64 of `bytes`, by the browser's own encoder where it has one. */
function base64(bytes: Uint8Array): string {
  const own = (bytes as Uint8Array & { toBase64?(): string }).toBase64;
  if (own) return own.call(bytes);
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/**
 * A file Pane's {@link HostFiles} over a Stoa Host client. A Host that cannot edit files is
 * read once instead of watched, and refuses saves. Versions a watch reports without their kind
 * take the kind the file was last known to have (read once when even the first lacks it); with
 * none to take, the version is a failure the Pane shows.
 */
export function hostFiles(client: StoaDaemonClient, can: HostFileAbilities): HostFiles {
  const read = (target: FileTarget) => client.readFile(target.cwd, target.path);
  return {
    read,
    async watch(target, report) {
      if (!can.edits) {
        const { size, modifiedAt, revision, kind, mime } = await read(target);
        const initial = {
          status: "ready" as const,
          size,
          modifiedAt,
          revision,
          kind,
          mimeType: mime,
        };
        return { initial, unsubscribe() {} };
      }
      let known: { kind: FileKind; mimeType: string } | undefined;
      const described = (version: FileVersion): FileObservation => {
        if (version.status !== "ready") return version;
        const { kind, mimeType } = version;
        if (kind && mimeType) known = { kind, mimeType };
        if (known) return { ...version, ...known };
        return { ...version, status: "error", error: text("panels.file.noKind") };
      };
      const subscription = await client.subscribeFile(target, (version) =>
        report(described(version)),
      );
      try {
        const first = subscription.initial;
        const untyped = first.status === "ready" && !(first.kind && first.mimeType);
        if (untyped && !known) {
          const file = await read(target);
          known ??= { kind: file.kind, mimeType: file.mime };
        }
        return { initial: described(first), unsubscribe: () => void subscription.unsubscribe() };
      } catch (cause) {
        await subscription.unsubscribe().catch(() => undefined);
        throw cause;
      }
    },
    async write(target, content, over) {
      if (!can.edits) throw new Error(CANNOT_EDIT);
      const expected = {
        ...target,
        expectedModifiedAt: over.modifiedAt,
        expectedRevision: over.revision,
      };
      if (typeof content === "string") return client.writeFile({ ...expected, content });
      if (!can.savesBytes) throw new Error(CANNOT_SAVE_BYTES);
      return client.writeFile({ ...expected, content: base64(content), contentEncoding: "base64" });
    },
    async previewUrl(target, bytes, mimeType) {
      // Kept as an attachment of this device, so the preview loads from a local URL.
      const id = previewAttachmentId({
        mimeType,
        path: `${target.cwd}/${target.path}`,
        byteLength: bytes.length,
        revision: `${Date.now()}`,
      });
      const fileName = fileNameOfPath(target.path);
      const attachment = await stored.keepBytes({ id, bytes, mimeType, fileName });
      const url = await stored.lendPreviewUrl(attachment);
      let kept = true;
      const release = () => {
        if (!kept) return;
        kept = false;
        void stored.returnPreviewUrl({ attachment, url });
      };
      return { url, release };
    },
  };
}

/**
 * The handle of the file a Pane shows, while the current scope lives: none until the Pane's Host
 * is connected and the file is named, and a new one whenever the Host's client, its file features,
 * the file or its absolute path change (the old one is closed). It observes the file while
 * `observing` holds.
 */
export function hostFileHandle(input: {
  model: PaneModel;
  target: Accessor<FileTarget | null>;
  absolutePath: Accessor<string>;
  observing: Accessor<boolean>;
}): Accessor<FileHandle | null> {
  const spec = computed(
    () => {
      const client = input.model.client();
      const target = input.target();
      if (!client || !target) return null;
      const flags = input.model.features();
      return {
        client,
        target,
        absolutePath: input.absolutePath(),
        can: {
          edits: flags?.workspaceFileEditing === true,
          savesBytes: flags?.fileByteWrites === true,
        },
      };
    },
    {
      equals: (a, b) =>
        a === b ||
        (a !== null &&
          b !== null &&
          a.client === b.client &&
          a.target.cwd === b.target.cwd &&
          a.target.path === b.target.path &&
          a.absolutePath === b.absolutePath &&
          a.can.edits === b.can.edits &&
          a.can.savesBytes === b.can.savesBytes),
    },
  );
  const handle = signal<FileHandle | null>(null);
  effect(() => {
    const open = spec();
    if (!open) return handle.set(null);
    const opened = new FileHandle(
      hostFiles(open.client, open.can),
      { cwd: open.target.cwd, path: open.target.path },
      open.absolutePath,
    );
    handle.set(opened);
    onCleanup(() => opened.dispose());
  });
  effect(() => handle()?.follow(input.observing()));
  return handle;
}
