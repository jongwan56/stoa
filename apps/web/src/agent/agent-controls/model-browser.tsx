/**
 * The model list. On every provider it lists the providers, each with how many models it has, that
 * it is loading or that it failed; a press opens its models. Inside a provider it lists the models,
 * each with its description and the chosen one checked. Searching on every provider (or, where
 * asked, once its field has the cursor) lists every provider's models, each led by its provider's
 * name. A provider that failed offers to look again.
 */
import { text } from "@stoa/agent-core/i18n/text";
import {
  EVERY_PROVIDER,
  insideProvider,
  type ModelListPage,
  openingPage,
} from "@stoa/agent-core/model-route";
import {
  allModelRows,
  chosenModelLabel,
  descriptionWithProvider,
  type ModelRow,
  type ProviderChoice,
  searchModelRows,
} from "@stoa/agent-core/provider-picker";
import { ICON_SIZE } from "@stoa/agent-core/ui-tokens";
import {
  type Accessor,
  type Child,
  computed,
  For,
  type MaybeAccessor,
  read,
  signal,
  untrack,
} from "@stoa/view";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { AlertTriangle, Check, ChevronRight, Search } from "@/ui/icons";
import { Button as PaneButton, pressHandlers } from "../controls/button";
import { LoadingSpinner } from "../display/loading-spinner";
import type { SheetHeader } from "../overlays/sheet";
import { ProviderMark } from "./provider-mark";

export interface ModelBrowserInput {
  providers: Accessor<readonly ProviderChoice[]>;
  provider: Accessor<string>;
  model: Accessor<string>;
  loading: Accessor<boolean>;
  serverId: Accessor<string | null>;
  /** Nobody chose the model: it shows as the agent's default. */
  isDefault?: Accessor<boolean | undefined>;
}

/** The model list's page, its search and the words its control shows. */
export function modelBrowser(input: ModelBrowserInput) {
  const page = signal<ModelListPage>(EVERY_PROVIDER);
  const query = signal("");
  const searching = signal(false);
  /** Each new page or reset empties the search field. */
  const round = signal(0);

  const browse = (next: ModelListPage) => {
    page.set(next);
    query.set("");
    searching.set(false);
    round.set(round.peek() + 1);
  };
  const showAll = () => browse(EVERY_PROVIDER);

  const header = computed((): SheetHeader => {
    const current = page();
    const inside = current.kind === "provider" ? current : null;
    const search = {
      onChange: (value: string) => query.set(value),
      onFocus: () => searching.set(true),
      onBlur: () => searching.set(false),
      resetKey: `${inside?.providerId ?? "all"}:${round()}`,
      placeholder: text(
        inside ? "modelSelector.searchPlaceholder" : "modelSelector.searchAllPlaceholder",
      ),
      autoFocus: true,
      testID: inside ? "model-search-input" : "model-search-all-input",
    };
    if (!inside) return { title: text("modelSelector.title"), search };
    return {
      title: inside.providerLabel,
      search,
      leading: (
        <ProviderMark
          provider={inside.providerId}
          serverId={input.serverId}
          size={ICON_SIZE.md}
          tone="foreground"
        />
      ),
      back: input.providers().length === 1 ? undefined : { onPress: showAll },
    };
  });

  const chosenLabel = computed(() =>
    chosenModelLabel({
      providers: input.providers(),
      provider: input.provider(),
      model: input.model(),
      loading: input.loading(),
    }),
  );
  /** The control's words: the chosen model, marked as the default when nobody chose it. */
  const triggerLabel = computed(() => {
    const label = chosenLabel();
    const placeholder =
      label === text("modelSelector.loading") || label === text("modelSelector.selectModel");
    return input.isDefault?.() && !placeholder
      ? text("agentControls.defaultValue", { value: label })
      : label;
  });
  /** The popover's height for the page's rows: 40px a row past 80px, within 220–400px. */
  const height = computed(() => {
    const current = page();
    const providers =
      current.kind === "all"
        ? input.providers()
        : input.providers().filter(({ id }) => id === current.providerId);
    const rows = allModelRows(providers).length;
    return Math.max(220, Math.min(400, 80 + 40 * rows));
  });

  return {
    input,
    page,
    query,
    searching,
    header,
    chosenLabel,
    triggerLabel,
    height,
    /** Where the list opens: the chosen model's provider, or every provider. */
    prepareToOpen() {
      page.set(
        openingPage(untrack(input.providers), untrack(input.provider), untrack(input.model)),
      );
    },
    /** Empties the search as the list closes, keeping its page. */
    reset() {
      query.set("");
      searching.set(false);
      round.set(round.peek() + 1);
    },
    showAll,
    open(provider: Pick<ProviderChoice, "id" | "label">) {
      browse(insideProvider(provider));
    },
  };
}

export type ModelBrowserState = ReturnType<typeof modelBrowser>;

function Listing(props: { testID: string; padded?: boolean; children: Child }): Child {
  return (
    <div
      data-testid={props.testID}
      class={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain pb-8", props.padded && "pt-1")}
    >
      {props.children}
    </div>
  );
}

function Notice(props: {
  glyph: Child;
  testID?: MaybeAccessor<string | undefined>;
  children: Child;
}): Child {
  return (
    <div
      data-testid={props.testID}
      class="flex flex-col items-center gap-2 p-4 text-center text-muted-foreground"
    >
      {props.glyph}
      {props.children}
    </div>
  );
}

/** A row of the list: a press picks it, and it keeps the press from the Pane around it. */
function Row(props: {
  testID: MaybeAccessor<string>;
  mark: Child;
  title: MaybeAccessor<string>;
  detail?: MaybeAccessor<string | undefined>;
  end: Child;
  selected?: MaybeAccessor<boolean>;
  onPress(): void;
}): Child {
  const detail = () => read(props.detail);
  return (
    <Button
      variant="ghost"
      class="h-auto min-h-9 touch:min-h-(--size-touch-target) w-full min-w-0 justify-start gap-2 px-3 py-2 text-left font-normal"
      data-testid={props.testID}
      aria-selected={props.selected === undefined ? undefined : () => String(read(props.selected))}
      onClick={pressHandlers({ onPress: props.onPress }).onClick}
    >
      <span class="flex w-4 shrink-0 items-center justify-center">{props.mark}</span>
      <span
        class={() => (detail() ? "flex min-w-0 flex-1 items-baseline gap-2" : "min-w-0 flex-1")}
      >
        <span class="shrink-0 truncate text-foreground">{props.title}</span>
        {() =>
          detail() ? (
            <span class="min-w-0 shrink truncate text-meta text-muted-foreground">{detail}</span>
          ) : null
        }
      </span>
      {props.end}
    </Button>
  );
}

/** A provider row's end: how many models it has, that it loads or failed, and the way in. */
function Readiness(props: { provider: Accessor<ProviderChoice> }): Child {
  return (
    <span class="ml-auto flex shrink-0 items-center gap-1 text-muted-foreground">
      <span class="flex min-w-0 shrink items-center gap-1 text-meta">
        {() => {
          const models = props.provider().models;
          if (models.kind === "models") {
            const count = models.rows.length;
            return text(
              count === 1 ? "modelSelector.modelCount" : "modelSelector.modelCountPlural",
              { count },
            );
          }
          if (models.kind === "loading")
            return [
              <LoadingSpinner size={ICON_SIZE.sm} color="currentColor" />,
              text("modelSelector.loadingShort"),
            ];
          return [<AlertTriangle />, text("modelSelector.error")];
        }}
      </span>
      <ChevronRight />
    </span>
  );
}

export function ModelBrowser(props: {
  state: ModelBrowserState;
  onSelect(provider: string, modelId: string): void;
  onRetry?(provider: string): void;
  retrying?: Accessor<boolean>;
  /** Search every provider's models as soon as the field has the cursor, before any typing. */
  searchAllOnFocus?: boolean;
  /** Shown on the providers page in place of the providers. */
  rootContent?: Child;
}): Child {
  const { state } = props;
  const { input } = state;
  const inside = computed(() => {
    const current = state.page();
    return current.kind === "provider" ? current.providerId : null;
  });
  const models = computed(() => {
    const id = inside();
    return id === null ? undefined : input.providers().find((choice) => choice.id === id)?.models;
  });
  const words = () => state.query().trim();
  const across = computed(
    () =>
      inside() === null &&
      (words().length > 0 || (Boolean(props.searchAllOnFocus) && state.searching())),
  );
  const rows = computed((): ModelRow[] => {
    const own = models();
    const pool =
      own?.kind === "models" ? own.rows : across() ? allModelRows(input.providers()) : [];
    return searchModelRows(pool, words().toLowerCase());
  });
  const screen = computed(() => {
    const kind = models()?.kind;
    if (kind === "loading" || kind === "error") return kind;
    if (inside() !== null || across()) return rows().length > 0 ? "models" : "nothing";
    return "providers";
  });
  const serverId = input.serverId;

  return () => {
    switch (screen()) {
      case "loading":
        return (
          <Notice glyph={<LoadingSpinner size={ICON_SIZE.sm} color="currentColor" />}>
            <p>{text("modelSelector.loadingShort")}</p>
          </Notice>
        );
      case "error":
        return (
          <Notice glyph={<AlertTriangle />}>
            <p>
              {() => {
                const failure = models();
                return failure?.kind === "error" ? failure.message : "";
              }}
            </p>
            {() => {
              const provider = inside();
              const retry = props.onRetry;
              if (!retry || provider === null) return null;
              return (
                <PaneButton
                  variant="default"
                  disabled={() => props.retrying?.() ?? false}
                  onPress={() => retry(provider)}
                >
                  {() =>
                    text(props.retrying?.() ? "modelSelector.retrying" : "modelSelector.retry")
                  }
                </PaneButton>
              );
            }}
          </Notice>
        );
      case "nothing":
        return (
          <Notice glyph={<Search />} testID={() => (across() ? "model-search-empty" : undefined)}>
            <p>
              {() =>
                across()
                  ? text("modelSelector.noMatchesForQuery", { query: words() })
                  : text("modelSelector.noMatches")
              }
            </p>
          </Notice>
        );
      case "models":
        return (
          <Listing testID="compact-model-list" padded>
            <For each={rows} keyBy={(row) => row.key}>
              {(row) => {
                const picked = () =>
                  row().provider === input.provider() && row().id === input.model();
                return (
                  <Row
                    testID={() => `model-row-${row().provider}-${row().id}`}
                    title={() => row().label}
                    detail={() => (across() ? descriptionWithProvider(row()) : row().description)}
                    mark={
                      <ProviderMark
                        provider={() => row().provider}
                        serverId={serverId}
                        size={ICON_SIZE.sm}
                      />
                    }
                    selected={picked}
                    end={
                      <span class="ml-auto grid w-4 shrink-0 place-items-center text-muted-foreground">
                        {() => (picked() ? <Check /> : null)}
                      </span>
                    }
                    onPress={() => props.onSelect(untrack(row).provider, untrack(row).id)}
                  />
                );
              }}
            </For>
          </Listing>
        );
      default:
        return (
          <Listing testID="compact-provider-list">
            {props.rootContent ?? <ProviderRows state={state} serverId={serverId} />}
          </Listing>
        );
    }
  };
}

function ProviderRows(props: {
  state: ModelBrowserState;
  serverId: Accessor<string | null>;
}): Child {
  const providers = props.state.input.providers;
  const any = computed(() => providers().length > 0);
  return () =>
    any() ? (
      <div class="divide-y divide-border">
        <For each={providers} keyBy={(provider) => provider.id}>
          {(provider) => (
            <div>
              <Row
                testID={() => `model-provider-${provider().id}`}
                title={() => provider().label}
                mark={
                  <ProviderMark
                    provider={() => provider().id}
                    serverId={props.serverId}
                    size={ICON_SIZE.sm}
                  />
                }
                end={<Readiness provider={provider} />}
                onPress={() => props.state.open(untrack(provider))}
              />
            </div>
          )}
        </For>
      </div>
    ) : (
      <Notice glyph={<Search />}>
        <p>{text("modelSelector.noMatches")}</p>
      </Notice>
    );
}
