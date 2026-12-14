import { text } from "@stoa/agent-core/i18n/text";
import { type Accessor, type Child, signal } from "@stoa/view";
import { CircleHelp } from "@/ui/icons";
import { RawCopy } from "../tool-calls/call-details";
import { disclosureHold } from "./disclosure";
import { ExpandableBadge } from "./expandable-badge";

/**
 * Something the agent reported that the conversation cannot draw, named by its kind. It opens in
 * place to the copy of what it carried, which says when the copy was cut short (Stoa patch
 * 0020).
 */
export function UnsupportedItemRow(
  props: Accessor<{ kind: string; raw: string; truncated?: boolean }>,
): Child {
  const hold = disclosureHold();
  const open = signal(false);
  return (
    <ExpandableBadge
      testID="unsupported-item"
      state={() => ({
        label: text("agentStream.unsupported.item", { kind: props().kind }),
        icon: CircleHelp,
        expanded: open(),
        interactive: true,
        hasDetails: true,
      })}
      onToggle={() => hold(() => open.update((value) => !value))}
      details={() => (
        <div class="p-2">
          {RawCopy(() => {
            const { raw, truncated } = props();
            return { text: raw, truncatedAt: truncated ? raw.length : undefined };
          })}
        </div>
      )}
    />
  );
}
