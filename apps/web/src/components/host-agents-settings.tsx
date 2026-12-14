import { agentText } from "@stoa/agent-core/agent-text";
import {
  type Accessor,
  type Child,
  computed,
  For,
  type MaybeAccessor,
  read,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { hostAgentEnabledLabel } from "@/lib/app-labels";
import { Alert } from "@/ui/alert";
import { Button } from "@/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/ui/dialog";
import { IconButton } from "@/ui/icon-button";
import { Bot, Plus, RefreshCw, Trash2 } from "@/ui/icons";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { Switch } from "@/ui/switch";
import { api } from "../api";
import type {
  HostAgent,
  HostAgentInventory,
  HostAgentsAction,
} from "../generated/v3-http-api.schema";
import { hasProviderIcon, providerIcon } from "./provider-icon";
import { SettingsContentRow, SettingsDisclosure, SettingsGroup } from "./settings-group";

/** Splits a command line into arguments. Whitespace separates them, and double or single quotes
 * keep spaces inside one; backslashes stay as written so Windows paths need no escaping. */
export function commandArguments(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: string | null = null;
  for (const char of line.trim()) {
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) throw new Error(text("hosts.agents.unclosedQuote"));
  if (started) words.push(word);
  return words;
}

function commandLine(command: readonly string[]) {
  return command.map((word) => (/\s/.test(word) ? `"${word}"` : word)).join(" ");
}

/** An agent's mark, as the Pane it opens shows it. */
function agentIcon(provider: string, className: string): Child {
  return hasProviderIcon(provider)
    ? providerIcon({ provider, class: className })
    : Bot({ class: className });
}

/**
 * The Host's agents as its the Host registry reports them: the installed ones can be turned on or
 * off for Stoa, and an ACP agent the list lacks can be added by its name and command.
 * the Host decides what is installed, the same way the Host launches the agent.
 */
export function HostAgentsSettings(props: {
  hostId: string;
  online: MaybeAccessor<boolean>;
  /** The agents the Host last reported; `undefined` until it reports them. */
  inventory: Accessor<HostAgentInventory | undefined>;
  change?: typeof api.hostAgents;
}): Child {
  const { hostId } = props;
  const change = props.change ?? api.hostAgents;
  const busy = signal<string | null>(null);
  const error = signal<string | null>(null);
  const updating = signal<HostAgent | null>(null);
  const success = signal<string | null>(null);
  const removing = signal<HostAgent | null>(null);
  const label = signal("");
  const command = signal("");
  const disabled = () => !read(props.online) || busy() !== null;

  async function run(key: string, action: HostAgentsAction) {
    if (untrack(busy)) return false;
    busy.set(key);
    error.set(null);
    success.set(null);
    try {
      // The Host's agents afterwards reach every client, this one included.
      return await change(hostId, action);
    } catch (reason) {
      error.set(reason instanceof Error ? reason.message : text("hosts.agents.changeFailed"));
      return false;
    } finally {
      busy.set(null);
    }
  }

  async function add(event: SubmitEvent) {
    event.preventDefault();
    let words: string[];
    try {
      words = commandArguments(untrack(command));
    } catch (reason) {
      error.set(reason instanceof Error ? reason.message : String(reason));
      return;
    }
    if (await run("add", { type: "addCustom", label: untrack(label).trim(), command: words })) {
      label.set("");
      command.set("");
    }
  }

  const installed = computed(() => props.inventory()?.agents.filter((agent) => agent.available));
  const missing = computed(() => props.inventory()?.agents.filter((agent) => !agent.available));
  const reported = computed(() => props.inventory() !== undefined);
  const row = (agent: Accessor<HostAgent>) => (
    <li class="divide-y divide-border">
      <div class="flex min-h-14 items-center gap-3 px-4 py-3">
        {() =>
          agentIcon(
            agent().id,
            agent().available ? "size-4 shrink-0" : "size-4 shrink-0 text-muted-foreground",
          )
        }
        <div class="grid min-w-0 flex-1 gap-1">
          <span
            class={() =>
              agent().available
                ? "text-control font-medium"
                : "text-control font-medium text-muted-foreground"
            }
          >
            {() => agent().label}
          </span>
          {() => {
            const { cli, id, label } = agent();
            if (!cli) return null;
            return (
              <div class="grid gap-1 text-caption text-muted-foreground">
                <span>
                  {cli.installed ?? text("hosts.agents.cli.installedUnknown")} ·{" "}
                  {cli.latest
                    ? text("hosts.agents.cli.latest", { version: cli.latest })
                    : text("hosts.agents.cli.latestUnknown")}
                </span>
                <code class="break-all">{cli.path}</code>
                {cli.outdated && (
                  <div class="flex flex-wrap items-center gap-2">
                    <span>{text("hosts.agents.cli.recommended")}</span>
                    {cli.updater ? (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={disabled}
                        aria-label={text("hosts.agents.cli.label", { name: label })}
                        onClick={() => updating.set(untrack(agent))}
                      >
                        {() =>
                          busy() === `update:${id}`
                            ? text("hosts.agents.cli.busy")
                            : text("hosts.agents.cli.update")
                        }
                      </Button>
                    ) : (
                      <span>{text("hosts.agents.cli.manual")}</span>
                    )}
                  </div>
                )}
              </div>
            );
          }}
          {() => {
            const current = agent();
            return current.custom && current.command?.length ? (
              <code class="text-caption break-all text-muted-foreground">
                {commandLine(current.command)}
              </code>
            ) : null;
          }}
          {() => {
            const { error: said, errorText } = agent();
            // A Host sentence reads in this page's language.
            const failure = said ? agentText(errorText, said) : null;
            return failure ? (
              <span class="text-caption break-words text-destructive">{failure}</span>
            ) : null;
          }}
        </div>
        <Show when={() => agent().custom}>
          <IconButton
            label={() => text("hosts.agents.delete", { name: agent().label })}
            disabled={disabled}
            onClick={() => removing.set(untrack(agent))}
          >
            <Trash2 />
          </IconButton>
        </Show>
        <Show
          when={() => agent().available}
          fallback={() =>
            agent().cli ? null : (
              <span class="text-caption text-muted-foreground">
                {text("hosts.agents.notInstalled")}
              </span>
            )
          }
        >
          <Switch
            aria-label={() => hostAgentEnabledLabel(agent().label)}
            checked={() => agent().enabled}
            disabled={disabled}
            onCheckedChange={(enabled) => {
              const id = untrack(agent).id;
              void run(id, { type: "setEnabled", id, enabled });
            }}
          />
        </Show>
      </div>
    </li>
  );

  return (
    <SettingsGroup
      id={`host-agents-title-${hostId}`}
      title={text("hosts.agents.title")}
      action={
        <Button
          variant="outline"
          disabled={disabled}
          onClick={() => void run("refresh", { type: "refresh" })}
        >
          <RefreshCw class={() => (busy() === "refresh" ? "animate-spin" : "")} />
          {() =>
            busy() === "refresh" ? text("hosts.agents.checking") : text("hosts.agents.recheck")
          }
        </Button>
      }
    >
      <SettingsContentRow>
        <p class="text-meta text-muted-foreground">{text("hosts.agents.description")}</p>
        <p class="text-meta text-muted-foreground">{text("hosts.agents.cli.hint")}</p>
        <Show when={success}>
          <p role="status" class="text-meta">
            {success}
          </p>
        </Show>
        <Show when={() => !read(props.online)}>
          <p class="text-meta text-muted-foreground">{text("hosts.onlineRequired")}</p>
        </Show>
        {() => {
          const failure = props.inventory()?.searchPathError;
          return failure ? (
            <p class="text-meta text-muted-foreground wrap-anywhere">
              {text("hosts.agents.searchPathFailed", { error: failure })}
            </p>
          ) : null;
        }}
        <Show when={error}>
          <Alert>{error}</Alert>
        </Show>
      </SettingsContentRow>
      <Show
        when={reported}
        fallback={
          <SettingsContentRow>
            <p class="text-meta text-muted-foreground">{text("hosts.agents.notReported")}</p>
          </SettingsContentRow>
        }
      >
        <Show when={() => installed()?.length === 0}>
          <SettingsContentRow>
            <p class="text-meta text-muted-foreground">{text("hosts.agents.none")}</p>
          </SettingsContentRow>
        </Show>
        <ul class="divide-y divide-border" aria-label={text("hosts.agents.list")}>
          <For each={installed} keyBy={(agent) => agent.id}>
            {row}
          </For>
          <For each={missing} keyBy={(agent) => agent.id}>
            {row}
          </For>
        </ul>
      </Show>
      <SettingsDisclosure label={text("hosts.agents.add.title")}>
        <SettingsContentRow>
          <form
            class="grid gap-3"
            aria-label={text("hosts.agents.add.title")}
            onSubmit={(event) => void add(event)}
          >
            <p class="text-meta text-muted-foreground">{text("hosts.agents.add.description")}</p>
            <div class="grid max-w-sm gap-2">
              <Label for={`host-agent-label-${hostId}`}>{text("hosts.agents.add.name")}</Label>
              <Input
                id={`host-agent-label-${hostId}`}
                value={label}
                maxLength={80}
                required
                disabled={disabled}
                onInput={(event) => label.set(event.currentTarget.value)}
              />
            </div>
            <div class="grid gap-2">
              <Label for={`host-agent-command-${hostId}`}>{text("hosts.agents.add.command")}</Label>
              <Input
                id={`host-agent-command-${hostId}`}
                value={command}
                placeholder="my-agent --acp"
                class="font-mono"
                required
                disabled={disabled}
                onInput={(event) => command.set(event.currentTarget.value)}
              />
            </div>
            <Button type="submit" variant="outline" class="w-fit" disabled={disabled}>
              <Plus />
              {() =>
                busy() === "add" ? text("hosts.agents.add.adding") : text("hosts.agents.add.submit")
              }
            </Button>
          </form>
        </SettingsContentRow>
      </SettingsDisclosure>
      <AlertDialog
        open={() => updating() !== null}
        onOpenChange={(open) => {
          if (!open) updating.set(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>
            {() =>
              text("hosts.agents.cli.title", {
                name: updating()?.label ?? "",
                version: updating()?.cli?.latest ?? "",
              })
            }
          </AlertDialogTitle>
          <AlertDialogDescription>
            {() => text("hosts.agents.cli.description", { method: updating()?.cli?.updater ?? "" })}
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel>{text("hosts.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={disabled}
              onClick={() => {
                const current = untrack(updating);
                if (!current?.cli?.latest) return;
                const { id, label, cli } = current;
                updating.set(null);
                void run(`update:${id}`, { type: "updateCli", id, expected: cli }).then(
                  (result) => {
                    if (!result) return;
                    const version = result.agents.find((agent) => agent.id === id)?.cli?.installed;
                    if (!version) error.set(text("hosts.agents.cli.installedUnknown"));
                    else success.set(text("hosts.agents.cli.done", { name: label, version }));
                  },
                );
              }}
            >
              {text("hosts.agents.cli.start")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={() => removing() !== null}
        onOpenChange={(open) => {
          if (!open && !untrack(busy)) removing.set(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>
            {() => text("hosts.agents.remove.title", { name: removing()?.label ?? "" })}
          </AlertDialogTitle>
          <AlertDialogDescription>{text("hosts.agents.remove.description")}</AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={() => busy() !== null}>
              {text("hosts.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={() => busy() !== null}
              onClick={() => {
                const agent = untrack(removing);
                if (!agent) return;
                void run(`remove:${agent.id}`, { type: "remove", id: agent.id }).then(() =>
                  removing.set(null),
                );
              }}
            >
              {() =>
                busy()?.startsWith("remove:")
                  ? text("hosts.agents.remove.deleting")
                  : text("hosts.agents.remove.confirm")
              }
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsGroup>
  );
}
