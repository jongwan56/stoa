import { z } from "zod";
import { absentText, maybeText, text, textList, textOrNull } from "./pane-fields.js";

/** An issue or change request a forge search found, which a draft can attach. */
export const ForgeSearchItemSchema = z.object({
  kind: z.enum(["issue", "change_request"]),
  number: z.number(),
  title: text,
  body: textOrNull,
  url: text,
  state: text,
  labels: textList,
  forge: maybeText,
  projectPath: maybeText,
  updatedAt: maybeText,
  baseRefName: absentText,
  headRefName: absentText,
});
export type ForgeSearchItem = z.output<typeof ForgeSearchItemSchema>;

/** Whether the forge's CLI can act for the user on a checkout. */
export type ForgeAuthState =
  | "authenticated"
  | "unauthenticated"
  | "cli_missing"
  | "no_remote"
  | "error";

/** The forge's web host, and the repository its links resolve against. */
export interface ForgeWeb {
  host: string;
  referenceRepository?: string;
}

export type CheckoutPrMergeMethod = "merge" | "squash" | "rebase";

/** One job of a change request's pipeline. */
export interface CheckoutPipelineJob {
  id: number;
  name: string;
  stage: string;
  status: string;
  rawStatus?: string;
  url: string | null;
  allowFailure: boolean;
  durationSeconds: number | null;
}
