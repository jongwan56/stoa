import {
  type Accessor,
  type Child,
  computed,
  type MaybeAccessor,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import { Switch } from "@/ui/switch";
import { api } from "../api";
import { hostConversationAgents, loadConversationAgents } from "../conversation";
import type {
  ConversationAgent,
  HostAgentInventory,
  HostTitles,
} from "../generated/v3-http-api.schema";
import { AgentChoiceControls } from "./agent-choice";
import { SettingsContentRow, SettingsGroup, SettingsRow } from "./settings-group";

/**
 * The Host's Titles setting: whether it names Workspaces, Tabs and Panes, and with which of its
 * agents, model and effort. Stoa's own setting, kept by the Host; the agent's settings stay as
 * they are. The agents and models are the ones the Host lists for its own features.
 */
export function HostTitlesSettings(props: {
  hostId: string;
  online: MaybeAccessor<boolean>;
  /** The agents and title setting the Host last reported; `undefined` until it reports them. */
  inventory: Accessor<HostAgentInventory | undefined>;
  change?: typeof api.hostAgents;
  loadAgents?: typeof loadConversationAgents;
}): Child {
  const { hostId } = props;
  const change = props.change ?? api.hostAgents;
  const loadAgents = props.loadAgents ?? loadConversationAgents;
  const online = () => read(props.online);
  const agents = hostConversationAgents(() => hostId, online, loadAgents);
  const titles = computed(() => props.inventory()?.titles ?? null);
  const busy = signal(false);
  const error = signal<string | null>(null);

  const listed = computed(() => {
    const current = agents();
    return current.status === "ready" ? current.entries : null;
  });
  /** The setting names an agent the Host does not have (any more). */
  const missing = computed(() => {
    const set = titles();
    const entries = listed();
    return Boolean(set && entries && !entries.some((entry) => entry.provider === set.agent));
  });
  /** The agent to name with: the setting's, or the Host's first in place of one it lacks. */
  const choice = computed((): ConversationAgent | null => {
    const set = titles();
    const entries = listed();
    if (!set || !entries) return null;
    if (!missing()) return { provider: set.agent, model: set.model, effort: set.effort };
    const first = entries[0];
    return first ? { provider: first.provider, effort: set.effort } : null;
  });
  const noAgent = () => listed()?.length === 0;
  /** Why the Host's agents could not be read, so the setting is not mistaken for one it lacks. */
  const listError = () => {
    const current = agents();
    return current.status === "failed" ? current.error : null;
  };
  const agentName = (id: string) =>
    listed()?.find((entry) => entry.provider === id)?.label ??
    ({ codex: "Codex", claude: "Claude Code" } as Record<string, string>)[id] ??
    id;

  async function save(next: HostTitles) {
    if (untrack(busy)) return;
    busy.set(true);
    error.set(null);
    try {
      // The Host's agents and this setting afterwards reach every client, this one included.
      await change(hostId, { type: "setTitles", titles: next });
    } catch (reason) {
      error.set(reason instanceof Error ? reason.message : text("hosts.titles.changeFailed"));
    } finally {
      busy.set(false);
    }
  }
  const setChoice = (agent: ConversationAgent, enabled: boolean) =>
    void save({ enabled, agent: agent.provider, model: agent.model, effort: agent.effort });

  return (
    <SettingsGroup id={`host-titles-title-${hostId}`} title={text("hosts.titles.title")}>
      <SettingsContentRow>
        <p class="text-meta text-muted-foreground">{text("hosts.titles.description")}</p>
        <Show when={() => !online()}>
          <p class="text-meta text-muted-foreground">{text("hosts.onlineRequired")}</p>
        </Show>
        <Show when={error}>
          <Alert>{error}</Alert>
        </Show>
      </SettingsContentRow>
      <Show when={listError}>
        <SettingsContentRow>
          <Alert
            data-testid="host-titles-list-error"
            action={
              <Button
                variant="outline"
                size="sm"
                disabled={() => !online()}
                onClick={() => void loadAgents(hostId)}
              >
                {text("hosts.titles.reload")}
              </Button>
            }
          >
            {() => text("hosts.titles.listFailed", { error: listError() })}
          </Alert>
        </SettingsContentRow>
      </Show>
      <Show
        when={titles}
        fallback={
          <SettingsContentRow>
            <p class="text-meta text-muted-foreground">{text("hosts.titles.notReported")}</p>
          </SettingsContentRow>
        }
      >
        {(set: Accessor<HostTitles>) => (
          <>
            <SettingsRow
              label={text("hosts.titles.automatic")}
              htmlFor={`host-titles-toggle-${hostId}`}
            >
              <Switch
                id={`host-titles-toggle-${hostId}`}
                checked={() => set().enabled}
                disabled={() => !online() || busy() || (!set().enabled && !choice())}
                onCheckedChange={(enabled) => {
                  if (!enabled) {
                    void save({ ...untrack(set), enabled: false });
                    return;
                  }
                  const shown = untrack(choice);
                  if (shown) setChoice(shown, true);
                }}
              />
            </SettingsRow>
            <Show when={() => set().enabled}>
              <SettingsContentRow>
                <span class="text-ui">{text("hosts.titles.agentModel")}</span>
                <Show
                  when={() => !noAgent()}
                  fallback={
                    <span class="text-description text-muted-foreground">
                      {text("hosts.titles.noAgent")}
                    </span>
                  }
                >
                  <Show when={missing}>
                    <p class="basis-full text-description text-warning" role="status">
                      {() => text("hosts.titles.missingAgent", { agent: agentName(set().agent) })}
                    </p>
                  </Show>
                  <div class="flex min-w-0 flex-1 items-center" data-testid="host-titles-agent">
                    <AgentChoiceControls
                      daemonId={hostId}
                      agents={agents}
                      agent={choice}
                      disabled={() => !online() || busy()}
                      reload={() => void loadAgents(hostId)}
                      choose={(agent) => setChoice(agent, true)}
                      failed={(message) => error.set(message)}
                    />
                  </div>
                </Show>
              </SettingsContentRow>
            </Show>
          </>
        )}
      </Show>
    </SettingsGroup>
  );
}
