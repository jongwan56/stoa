import type { AttachmentBytes, KeptAttachment } from "@stoa/agent-core/attachments/types";
import { browserAttachmentBytes, bytesToBase64 } from "./attachment-bytes";
import { getServices } from "./services";

const NATIVE_KEY = "stoa-native/";
const OMITTED_KEY = "stoa-native-omitted/";

/** Stoa: the storage key of an image a user message sent, which the Host reads from the
 * agent's native record: the message's ID on its row and the image's position among those the
 * agent read (patch 0037). */
export function nativeImageKey(serverId: string, messageId: string, index: number) {
  return `${NATIVE_KEY}${encodeURIComponent(serverId)}/${encodeURIComponent(messageId)}/${index}`;
}

/** Stoa: the storage key of an image a user message sent that its agent did not read, so no
 * record holds its bytes (patch 0037). */
export function omittedImageKey(serverId: string, messageId: string, position: number) {
  return `${OMITTED_KEY}${encodeURIComponent(serverId)}/${encodeURIComponent(messageId)}/${position}`;
}

export function isOmittedImage(attachment: KeptAttachment) {
  return attachment.storageKey.startsWith(OMITTED_KEY);
}

function nativeImage(attachment: KeptAttachment) {
  if (!attachment.storageKey.startsWith(NATIVE_KEY)) return null;
  const [serverId, messageId, index] = attachment.storageKey.slice(NATIVE_KEY.length).split("/");
  if (serverId === undefined || messageId === undefined || index === undefined) return null;
  return {
    serverId: decodeURIComponent(serverId),
    messageId: decodeURIComponent(messageId),
    index: Number(index),
  };
}

/** Where an image the Host reads from the agent's record is, if it is one. */
function remoteUrl(attachment: KeptAttachment): Promise<string> | null {
  if (isOmittedImage(attachment)) {
    return Promise.reject(new Error("The agent did not read this image"));
  }
  const native = nativeImage(attachment);
  if (native) {
    return getServices(native.serverId).attachmentUrl({
      messageId: native.messageId,
      index: native.index,
    });
  }
  return null;
}

function isRemote(attachment: KeptAttachment) {
  return nativeImage(attachment) !== null || isOmittedImage(attachment);
}

const local = browserAttachmentBytes;
/** Composer attachments stay in this browser; images of sent messages are read from the Host. */
export const paneAttachmentBytes: AttachmentBytes = {
  storageType: local.storageType,
  keep: (bytes) => local.keep(bytes),
  async base64(file) {
    const remote = remoteUrl(file);
    if (!remote) return local.base64(file);
    const response = await fetch(await remote, { credentials: "same-origin" });
    if (!response.ok) throw new Error(`The sent image could not be read (${response.status})`);
    return bytesToBase64(await response.arrayBuffer());
  },
  lendUrl: async (file) => remoteUrl(file) ?? local.lendUrl(file),
  async giveBackUrl(file, url) {
    if (!isRemote(file)) await local.giveBackUrl?.(file, url);
  },
  async remove(file) {
    if (!isRemote(file)) await local.remove(file);
  },
  sweep: (keep) => local.sweep(keep),
};
