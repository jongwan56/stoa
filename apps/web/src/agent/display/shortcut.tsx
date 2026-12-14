import { hardwareKeyboardPresent } from "@stoa/agent-core/hardware-keyboard";
import { type KeyName, onMac, writeKeys } from "@stoa/agent-core/shortcut-labels";
import type { Child } from "@stoa/view";
import { Kbd } from "@/ui/kbd";

/** The steps of a shortcut, or nothing when a step has no keys. */
function steps(keys?: KeyName[], chord?: KeyName[][]): KeyName[][] | null {
  const all = chord ?? (keys ? [keys] : []);
  return all.length > 0 && all.every((step) => step.length > 0) ? all : null;
}

/**
 * The keys that run something in the Pane, written the platform's way, one `kbd` per step of the
 * chord (a Stoa tooltip draws each as its translucent 6px key). Nothing is drawn while no hardware
 * keyboard has shown itself, or for a shortcut without keys, so the row it sits in keeps no gap for
 * it.
 */
export function Shortcut(props: { keys?: KeyName[]; chord?: KeyName[][] }): Child {
  const shown = steps(props.keys, props.chord);
  if (!shown) return null;
  const mac = onMac();
  const keys = shown.map((step) => <Kbd>{writeKeys(step, mac)}</Kbd>);
  return () => {
    if (!hardwareKeyboardPresent()) return null;
    return keys.length === 1 ? (
      keys[0]
    ) : (
      <span class="inline-flex flex-wrap items-center gap-1">{keys}</span>
    );
  };
}
