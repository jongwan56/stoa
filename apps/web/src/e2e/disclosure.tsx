import type { Child } from "@stoa/view";
import { LockOpen } from "@/ui/icons";
import { text } from "../i18n/text";

/** The name of the open lock that marks content the Stoa server carries without end-to-end encryption. */
export const UNENCRYPTED_LABEL = text("keys.unencrypted");

/** A sentence telling how the Stoa server carries content without end-to-end encryption. */
export function UnencryptedNote(props: { children: Child }): Child {
  return (
    <p class="flex items-start gap-1 text-caption text-muted-foreground">
      <LockOpen class="mt-px size-3.5 shrink-0" />
      <span>{props.children}</span>
    </p>
  );
}
