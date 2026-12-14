/**
 * What a Composer can hold besides its words, and how a device keeps the bytes of the images and
 * files a person attached. What a person attaches is what a draft keeps, so those types are read
 * off the draft's stored format (`draft-storage`).
 */
import type { userAttachmentSchema } from "@stoa/agent-core/draft-storage";
import type { AgentAttachment } from "@stoa/agent-protocol/pane-wire";
import type { z } from "zod";

/**
 * What a person put in the Composer themselves: an image kept on this device, an uploaded file, a
 * workspace file (or lines of it) the agent reads itself, or an issue or change request picked
 * from a forge search. It belongs to their draft.
 */
export type OwnAttachment = z.output<typeof userAttachmentSchema>;

type Own<Kind extends OwnAttachment["kind"]> = Extract<OwnAttachment, { kind: Kind }>;

/**
 * An attachment whose bytes this device keeps (in the hosted Web's IndexedDB, or a file on disk):
 * `storageKey` finds them in the store, `createdAt` is when it was kept.
 */
export type KeptAttachment = Own<"image">["metadata"];

/** A file of the Pane's workspace: all of it, or the lines a person selected (both inclusive). */
export type WorkspaceFileAttachment = Own<"workspace_file">;
export type FileLines = WorkspaceFileAttachment["selection"];

// Context attached for an agent from outside its Composer, held by scope (`context-attachments`).

type Box = "x" | "y" | "width" | "height";
type SourceLocation = { [Name in "fileName" | "componentName"]: string | null } & {
  [Place in "lineNumber" | "columnNumber"]: number | null;
};

/** An element a person picked in a browser preview, with what the agent needs to find it. */
export interface PickedElement {
  url: string;
  selector: string;
  tag: string;
  text: string;
  outerHTML: string;
  computedStyles: { [property: string]: string };
  boundingRect: { [Edge in Box]: number };
  reactSource: SourceLocation | null;
  parentChain: string[];
  children: string[];
  comment?: string;
  /** The element as it looked, sent to the agent as an image. */
  screenshot?: KeptAttachment;
  /** The whole description, as the agent receives it. */
  formatted: string;
}

type ChangeRequestPart = "comment" | "review" | "check";

/** A comment, review or check of a change request, by the forge it came from. */
export type ChangeRequestContextKind =
  | `forge.change_request_${ChangeRequestPart}`
  | `github.pull_request_${ChangeRequestPart}`;

/** Part of a change request attached as context: its title, and the text the agent receives. */
export type ChangeRequestContext = {
  [Kind in ChangeRequestContextKind]: {
    kind: Kind;
    id: string;
    title: string;
    text: string;
    subtitle?: string;
    url?: string | null;
  };
}[ChangeRequestContextKind];

/** Context a scope holds for its Composers: a picked element, a review draft or change-request part. */
export type ContextAttachment =
  | { kind: "browser_element"; attachment: PickedElement }
  | {
      kind: "review";
      attachment: Extract<AgentAttachment, { type: "review" }>;
      reviewDraftKey: string;
      commentCount: number;
    }
  | ChangeRequestContext;

/** Anything a Composer shows in its tray and sends. */
export type TrayAttachment = OwnAttachment | ContextAttachment;

// Keeping the bytes.

/** Bytes to keep, given in whichever form the caller has them, and what to call them. */
export interface BytesToKeep {
  source: { kind: "bytes"; bytes: Uint8Array } | { kind: "blob"; blob: Blob };
  /** Keeps the bytes under this id; a new one otherwise. */
  id?: string;
  mimeType?: string;
  fileName?: string | null;
}

/**
 * A device's store of attachment bytes. An address to show them is lent: whoever borrowed one gives
 * it back when the preview goes. `sweep` drops every file whose id is not among those to keep.
 */
export interface AttachmentBytes {
  readonly storageType: KeptAttachment["storageType"];
  keep(bytes: BytesToKeep): Promise<KeptAttachment>;
  base64(file: KeptAttachment): Promise<string>;
  lendUrl(file: KeptAttachment): Promise<string>;
  giveBackUrl?(file: KeptAttachment, url: string): Promise<void>;
  remove(file: KeptAttachment): Promise<void>;
  sweep(keep: ReadonlySet<string>): Promise<void>;
}
