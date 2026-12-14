import { text } from "@stoa/agent-core/i18n/text";
import type { HostBackgroundTask } from "@stoa/agent-protocol/host-wire";
import { type Accessor, type Child, computed, For, Show, untrack } from "@stoa/view";
import { ComposerTrackPill, ComposerTrackRow, StoppableTrackRow } from "./track-bar";

/** The commands the session still runs in the background, each with its stop where it has one. */
export function BackgroundCommandsTrack(props: {
  tasks: Accessor<readonly HostBackgroundTask[]>;
  /** Stops a command, where the agent does that. */
  onStop?: Accessor<((id: string) => Promise<void>) | undefined>;
}): Child {
  const commands = props.tasks;
  const named = (task: HostBackgroundTask) =>
    task.description || text("backgroundCommands.unnamed");
  const segments = computed(() => [
    { bucket: null, text: text("backgroundCommands.count", { count: commands().length }) },
  ]);
  return (
    <Show when={() => commands().length > 0}>
      <ComposerTrackPill
        testID="background-commands-track"
        segments={segments}
        panelTitle={text("backgroundCommands.title")}
      >
        <For each={commands} keyBy={(command) => command.id}>
          {(command) => (
            <StoppableTrackRow
              stopLabel={() => text("backgroundCommands.stop", { task: named(command()) })}
              stopTestID="background-command-stop"
              onStop={() => {
                const stop = props.onStop?.();
                return stop && (() => stop(untrack(command).id));
              }}
            >
              <ComposerTrackRow>
                {() =>
                  command().kind === "shell" ? (
                    <code class="min-w-0 select-text whitespace-pre-wrap wrap-anywhere font-(family-name:--font-code) text-code text-foreground">
                      {() => named(command())}
                    </code>
                  ) : (
                    <span class="min-w-0 select-text whitespace-pre-wrap wrap-anywhere text-ui text-foreground">
                      {() => named(command())}
                    </span>
                  )
                }
              </ComposerTrackRow>
            </StoppableTrackRow>
          )}
        </For>
      </ComposerTrackPill>
    </Show>
  );
}
