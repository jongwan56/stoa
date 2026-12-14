/**
 * Stoa: a choice made in a Pane's controls (model, effort, mode and options) is saved as the
 * default automatically. Native choices go into the agent's own settings where the CLI reads them
 * too; ACP Auto Accept goes into the Host's provider configuration. What a save did shows as a toast by the Composer, never in the
 * conversation.
 */

import { text } from "@stoa/agent-core/i18n/text";
import type { Toaster } from "@stoa/agent-core/toast";
import type { NativeSettingsChoices, NativeSettingsOutcome } from "@stoa/agent-protocol/host-wire";
import { createContext, readContext } from "@stoa/view";

type SaveSettings = (input: {
  provider: string | null;
  choices: NativeSettingsChoices;
}) => Promise<NativeSettingsOutcome>;

/** A Pane's saving of choices. */
export interface NativeSettings {
  /** Saves `choices` for `provider` and tells the outcome. */
  save(provider: string | null, choices: NativeSettingsChoices): void | Promise<void>;
}

/** The Pane's saving of choices; none where the Pane saves nothing (shared conversations). */
export const NativeSettingsContext = createContext<NativeSettings | null>(null, "native-settings");

export function createNativeSettings(store: SaveSettings, toast: Toaster): NativeSettings {
  return {
    save(provider, choices) {
      return store({ provider, choices }).then(
        (outcome) => {
          const message = outcomeMessage(outcome);
          if (message) toast.show(message);
        },
        (cause: unknown) => toast.error(cause),
      );
    },
  };
}

/** The Pane's saving of choices, read where a view is set up. */
export function nativeSettings(): NativeSettings | null {
  return readContext(NativeSettingsContext);
}

/** What a save did, in one line: saved, outranked by a named settings layer, or kept for now. */
export function outcomeMessage(outcome: NativeSettingsOutcome): string | null {
  const winner = outcome.overridden[0];
  if (winner) {
    const name = layerName(winner);
    return text("agentControls.nativeSettings.overridden", {
      layer: winner.path ? `${name} (${winner.path})` : name,
    });
  }
  if (outcome.sessionOnly.length) return text("agentControls.nativeSettings.keptForSession");
  if (outcome.saved.length) return text("agentControls.nativeSettings.saved");
  return null;
}

const layerKeys: Readonly<Record<string, string>> = {
  project: "project",
  local: "local",
  managed: "managed",
  mdm: "managed",
  legacyManagedConfigTomlFromFile: "managed",
  legacyManagedConfigTomlFromMdm: "managed",
  flag: "flag",
  sessionFlags: "flag",
  system: "system",
};

/** A Claude or Codex settings layer, or an environment variable, named in the App's language. */
function layerName({ by, variable }: NativeSettingsOutcome["overridden"][number]): string {
  if (by === "environment")
    return text("agentControls.nativeSettings.layers.environment", { variable: variable ?? "" });
  const key = Object.hasOwn(layerKeys, by) ? layerKeys[by] : undefined;
  return key ? text(`agentControls.nativeSettings.layers.${key}`) : by;
}
