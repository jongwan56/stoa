import { agentText } from "@stoa/agent-core/agent-text";
import { text } from "@stoa/agent-core/i18n/text";
import type { AgentMcpStartupReport, AgentWarning } from "@stoa/agent-protocol/agent-types";
import { type Accessor, type Child, computed, For, Show } from "@stoa/view";
import { ComposerTrackPill, ComposerTrackRow } from "./track-bar";

/**
 * The agent's warnings, as Codex's terminal counts them in its footer ("⚠ 3 warnings · f2 to
 * view") and lists them in its warnings view: a pill with the warning sign and the count, whose
 * panel names where each comes from ("Startup", "Deprecation", "MCP · docs") over what it says,
 * Codex's words as given. Nothing while there is none.
 */
export function WarningsTrack(props: {
  warnings: Accessor<readonly AgentWarning[] | undefined>;
}): Child {
  const warnings = computed(() => props.warnings() ?? []);
  const segments = computed(() => [
    {
      bucket: "warning" as const,
      text: text("agentStream.warnings.count", { count: warnings().length }),
    },
  ]);
  return (
    <Show when={() => warnings().length > 0}>
      <ComposerTrackPill
        testID="warnings-header"
        segments={segments}
        panelTitle={text("agentStream.warnings.title")}
      >
        {/* The list only grows, each warning in its place. */}
        <For each={warnings} keyBy={(_, index) => index}>
          {(warning) => (
            <ComposerTrackRow>
              <div class="flex min-w-0 flex-auto flex-col gap-1 py-1">
                <span class="min-w-0 truncate text-ui text-foreground">
                  {() => origin(warning())}
                </span>
                <For each={() => said(warning())} keyBy={(_, index) => index}>
                  {(words) => (
                    <span class="min-w-0 whitespace-pre-wrap break-words text-caption text-muted-foreground">
                      {words}
                    </span>
                  )}
                </For>
              </div>
            </ComposerTrackRow>
          )}
        </For>
      </ComposerTrackPill>
    </Show>
  );
}

/** Where the terminal's warnings view says a warning comes from. */
function origin(warning: AgentWarning): string {
  if (warning.source === "mcpServer")
    return text("agentStream.warnings.source.mcpServer", { server: warning.server });
  return text(`agentStream.warnings.source.${warning.source}`);
}

/** What the terminal's warnings view says of a warning, in the agent's own words. */
function said(warning: AgentWarning): string[] {
  if (warning.source !== "mcpServer")
    return warning.details.map((detail) => agentText(detail.text, detail.message));
  return warning.reports.map((report) => mcpReport(warning.server, report));
}

function mcpReport(server: string, report: AgentMcpStartupReport): string {
  if (report.status === "cancelled") return text("agentStream.warnings.mcpCancelled");
  const error = report.error ?? text("agentStream.warnings.mcpFailed", { server });
  return report.signInRequired
    ? `${error}\n\n${text("agentStream.warnings.signInRequired")}`
    : error;
}
