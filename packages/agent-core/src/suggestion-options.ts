import type { TextSpan } from "./text-search";

/** The mark a row of the Composer's `/` and `@` suggestions leads with. */
export type SuggestionIcon =
  | "command"
  | "skill"
  | "plugin"
  | "archive"
  | "new-draft"
  | "file"
  | "directory";

/** A row of the Composer's `/` and `@` suggestions. */
export interface SuggestionOption {
  id: string;
  label: string;
  icon: SuggestionIcon;
  /** Where the typed query matched in `label`, drawn marked. */
  matched?: readonly TextSpan[];
  /** What a command takes, drawn after its name. */
  argumentHint?: string;
  description?: string;
  /** Who offers it when not the agent itself, such as `Skill`, Stoa or a plugin. */
  tag?: string;
}

/** What the suggestions show in place of rows: a wait, a note, or a failure with a retry. */
export type SuggestionStatus =
  | { kind: "loading" | "empty"; message: string }
  | {
      kind: "error";
      title: string;
      reason?: string;
      /** Asks again; the failure offers a retry button when given. */
      retry?: () => void;
    };
