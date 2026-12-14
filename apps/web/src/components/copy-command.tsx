import { type Child, type MaybeAccessor, read, Show, signal, untrack } from "@stoa/view";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { IconButton } from "@/ui/icon-button";
import { Check, Copy } from "@/ui/icons";

/** A selectable command and its adjacent row action. */
export function CopyCommand(props: { command: MaybeAccessor<string>; label: string }): Child {
  const command = () => read(props.command);
  const result = signal<{ command: string; copied: boolean } | null>(null);
  const feedback = () => {
    const last = result();
    return last?.command === command() ? last.copied : null;
  };
  async function copy() {
    const text = untrack(command);
    try {
      await navigator.clipboard.writeText(text);
      result.set({ command: text, copied: true });
    } catch {
      result.set({ command: text, copied: false });
    }
  }
  return (
    <div class="grid min-w-0 gap-2">
      <div class="flex min-w-0 items-start gap-2">
        <code class="min-w-0 flex-1 rounded-lg bg-field px-3 py-2 font-mono text-code whitespace-pre-wrap wrap-anywhere select-text">
          {command}
        </code>
        <IconButton label={props.label} tooltip onClick={() => void copy()}>
          {() => (feedback() === true ? <Check /> : <Copy />)}
        </IconButton>
      </div>
      <span role="status" class="sr-only">
        {() => (feedback() === true ? text("general.copy.copied") : "")}
      </span>
      <Show when={() => feedback() === false}>
        <Alert>{text("general.copy.failed")}</Alert>
      </Show>
    </div>
  );
}
