/**
 * The footer under a turn: a finished turn's copy and fork actions and how long it worked, or,
 * while a turn runs, the working mark with a fork of the session as it is now, the time running and
 * what the turn waits on. Every footer takes the same height, so a turn ending swaps its controls
 * without moving the rows above.
 */

import type { TurnFooterHost } from "@stoa/agent-core/conversation-layout";
import { formatDuration, formatMessageTimestamp } from "@stoa/agent-core/display-time";
import { type ForkBoundary, type ForkTarget, forkBoundaryAt } from "@stoa/agent-core/fork-boundary";
import { text } from "@stoa/agent-core/i18n/text";
import { assistantResponseText } from "@stoa/agent-core/stream-viewport";
import type { StreamItem } from "@stoa/agent-core/transcript";
import type { TurnTime } from "@stoa/agent-core/turn-clock";
import { SPACING } from "@stoa/agent-core/ui-tokens";
import type { AgentTurnRetry, AgentTurnStatus } from "@stoa/agent-protocol/agent-types";
import {
  type Accessor,
  type Child,
  computed,
  effect,
  onCleanup,
  Show,
  signal,
  untrack,
} from "@stoa/view";
import { AgentStatusIndicator } from "@/components/agent-status-indicator";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { Hint } from "@/ui/hint";
import { mediaQuery } from "@/ui/media";
import { surfaceActive } from "@/ui/surface";
import { SyncedLoader } from "../display/synced-loader";
import { CopyButton } from "./copy-button";
import { ForkMenu } from "./history-menus";

/** The space under a turn's footer, which the conversation also keeps under its last row. */
const TURN_FOOTER_BOTTOM_SPACING = SPACING[8];

/** Forks the agent's session up to a finished turn's answer. */
export type TurnForkHandler = (input: {
  target: ForkTarget;
  boundary: ForkBoundary;
}) => Promise<void> | void;
/**
 * Forks the session of the turn still running, as it is now; the copy goes on as a turn
 * interrupted at this moment.
 */
export type RunningForkHandler = (target: ForkTarget) => Promise<void> | void;

const finePointer = () => mediaQuery("(hover: hover) and (pointer: fine)")();

/** The wall clock to the second while the surface is shown; it holds still while hidden. */
function secondClock(): Accessor<number> {
  const active = surfaceActive();
  const now = signal(Date.now());
  effect(() => {
    if (!active()) return;
    untrack(() => now.set(Date.now()));
    const tick = setInterval(() => now.set(Date.now()), 1000);
    onCleanup(() => clearInterval(tick));
  });
  return now;
}

/** How long a turn has run since `since`, counting up each second. */
function Elapsed(props: { since: Date }): Child {
  const now = secondClock();
  return (
    <span
      class="shrink-0 whitespace-nowrap text-meta text-muted-foreground tabular-nums"
      data-testid="turn-working-elapsed"
    >
      {() => formatDuration(Math.max(0, now() - props.since.getTime()))}
    </span>
  );
}

/**
 * What failed in a request the turn waits to retry: a reached limit, a request that got no HTTP
 * response (refused, timed out or unanswered), or the API's error and its status.
 */
function failure(retry: AgentTurnRetry): string {
  if (retry.error === "rate_limit") return text("agentStream.retry.rateLimit");
  if (retry.errorStatus === null) return text("agentStream.retry.connectionError");
  return text("agentStream.retry.apiErrorStatus", { status: retry.errorStatus });
}

/**
 * A failed request the turn waits to retry, as the agent's terminal shows it in place of its
 * spinner: what failed, then the seconds left before the retry and the attempt, or that it is
 * retrying now (Stoa patch 0029).
 */
function RetryStatus(props: { retry: Accessor<AgentTurnRetry> }): Child {
  const now = secondClock();
  const wait = () => {
    const { retryAt, attempt, maxRetries } = props.retry();
    const due = Date.parse(retryAt);
    const left = Number.isFinite(due) ? due - now() : 0;
    const count = { attempt, max: maxRetries };
    return left > 0
      ? text("agentStream.retry.countdown", {
          time: formatDuration(Math.ceil(left / 1000) * 1000),
          ...count,
        })
      : text("agentStream.retry.retrying", count);
  };
  return (
    <span
      class="min-w-0 truncate text-meta text-muted-foreground tabular-nums"
      data-testid="turn-retry-status"
    >
      <span class="text-destructive">{() => failure(props.retry())}</span>
      {" · "}
      {wait}
    </span>
  );
}

/**
 * What the turn waits on in the agent's own words, as its terminal's status line shows it: the
 * message, then what failed (Stoa patch 0029).
 */
function StatusLine(props: { status: Accessor<AgentTurnStatus> }): Child {
  return (
    <Hint text={() => props.status().detail}>
      {(trigger) => (
        <span
          class="min-w-0 truncate text-meta text-muted-foreground"
          data-testid="turn-status"
          {...trigger}
        >
          <span class="text-foreground">{() => props.status().message}</span>
          {() => {
            const { detail } = props.status();
            return detail ? ` · ${detail}` : null;
          }}
        </span>
      )}
    </Hint>
  );
}

/** `value` as it last was when set, for what is drawn only while it is set and goes once it is not. */
function lastOf<T>(value: Accessor<T | null>): Accessor<T> {
  let last: T;
  return () => {
    last = value() ?? last;
    return last;
  };
}

interface WorkingProps {
  since: Date | null;
  retry: AgentTurnRetry | null;
  status: AgentTurnStatus | null;
  onFork?: RunningForkHandler;
}

/** The running turn's footer: the working mark, then a fork, the time running and what it waits on. */
function Working(props: Accessor<WorkingProps>): Child {
  const forkable = computed(() => Boolean(props().onFork));
  const since = computed(() => props().since, {
    equals: (before, after) => before?.getTime() === after?.getTime(),
  });
  const retry = computed(() => props().retry);
  const status = computed(() => (props().retry ? null : props().status));
  return (
    <div class="flex h-6 min-w-0 flex-row items-center justify-start gap-3">
      <div class="-ml-0.5 text-foreground">
        <SyncedLoader size={14} />
      </div>
      <Show when={forkable}>
        <ForkMenu onFork={(target) => untrack(props).onFork?.(target)} />
      </Show>
      {() => {
        const start = since();
        return start ? untrack(() => <Elapsed since={start} />) : null;
      }}
      <Show when={retry}>
        <RetryStatus retry={lastOf(retry)} />
      </Show>
      <Show when={status}>
        <StatusLine status={lastOf(status)} />
      </Show>
    </div>
  );
}

interface FinishedProps {
  /** The answer's Markdown, which the copy action copies. */
  answer?: () => string;
  completedAt?: Date;
  durationMs?: number | null;
  outcome?: TurnFooterHost["outcome"];
  onFork?: RunningForkHandler;
}

/**
 * A finished turn's footer: its copy and fork actions, then how long it worked. Pointing at the
 * duration shows when the turn ended instead; on a screen without a fine pointer, where nothing
 * points at it, both show. A turn with no known start shows when it ended. The two labels lie over
 * each other at the full width, so the swap keeps the taller one's height without measuring.
 */
function Finished(props: Accessor<FinishedProps>): Child {
  const pointed = signal(false);
  const worked = computed(() => {
    const { durationMs } = props();
    return durationMs == null
      ? ""
      : text("message.turnFooter.workedFor", { duration: formatDuration(durationMs) });
  });
  const ended = computed(() => {
    const { completedAt } = props();
    return completedAt ? formatMessageTimestamp(completedAt) : "";
  });
  const primary = () => worked() || ended();
  const labelled = computed(() => Boolean(primary()));
  const swaps = computed(() => Boolean(worked() && ended()));
  const endedShown = () => swaps() && pointed();
  const both = computed(() => swaps() && !finePointer());
  const name = () => text("message.turnFooter.endedAt", { duration: worked(), time: ended() });
  const copyable = computed(() => Boolean(props().answer));
  const forkable = computed(() => Boolean(props().onFork));
  const timing = "turn-footer-timing-label";

  const labels = () =>
    both() ? (
      <span
        data-testid={timing}
        class={() => cn("w-full shrink-0", props().outcome && "break-keep text-pretty")}
      >
        {name}
      </span>
    ) : (
      [
        <span
          aria-hidden={endedShown}
          data-testid={() => (endedShown() ? undefined : timing)}
          class={() => cn("w-full shrink-0", endedShown() && "opacity-0")}
        >
          {primary}
        </span>,
        <Show when={swaps}>
          <span
            aria-hidden={() => !endedShown()}
            data-testid={() => (endedShown() ? timing : undefined)}
            class={() => cn("-ml-[100%] w-full shrink-0", !endedShown() && "opacity-0")}
          >
            {ended}
          </span>
        </Show>,
      ]
    );
  const point = (on: boolean) => (event: PointerEvent) => {
    if (event.pointerType !== "touch") pointed.set(on);
  };

  return (
    <div class="flex min-h-6 min-w-0 flex-1 flex-row items-start gap-2">
      <Show when={() => copyable() || forkable()}>
        <div class="flex h-6 flex-row items-center gap-2">
          <Show when={copyable}>
            <CopyButton read={() => untrack(props).answer?.() ?? ""} class="-ml-1" />
          </Show>
          <Show when={forkable}>
            <ForkMenu onFork={(target) => untrack(props).onFork?.(target)} />
          </Show>
        </div>
      </Show>
      <Show when={() => props().outcome}>
        {(outcome: Accessor<NonNullable<FinishedProps["outcome"]>>) => (
          <AgentStatusIndicator state={outcome} label class="min-h-6" />
        )}
      </Show>
      {() => {
        if (!labelled()) return null;
        if (!swaps())
          return (
            <div class="flex min-h-6 min-w-0 flex-1 flex-row items-center text-meta text-muted-foreground">
              {labels}
            </div>
          );
        return (
          <Button
            variant="ghost"
            size="xs"
            aria-label={name}
            onPointerEnter={point(true)}
            onPointerLeave={point(false)}
            class="h-auto min-h-6 min-w-0 flex-1 justify-start whitespace-normal text-left text-meta font-normal text-muted-foreground"
          >
            {labels}
          </Button>
        );
      }}
    </div>
  );
}

/** A footer's slot, which every footer fills to the same height. */
function Slot(props: { testID?: string; label?: string; children: Child }): Child {
  const style = { "padding-bottom": `${TURN_FOOTER_BOTTOM_SPACING}px` };
  const classes = "flex min-h-[56px] flex-row items-center self-stretch";
  if (props.label) {
    return (
      <output
        aria-live="off"
        aria-label={props.label}
        data-testid={props.testID}
        class={classes}
        style={style}
      >
        {props.children}
      </output>
    );
  }
  return (
    <div data-testid={props.testID} class={classes} style={style}>
      {props.children}
    </div>
  );
}

/**
 * The footer's row in the conversation's column. The message above drops its bottom padding for
 * the footer, so this margin alone sets the gap: about as far below the text as the text sits
 * below a tool row, on Stoa's spacing scale.
 */
function Row(props: { children: Child }): Child {
  return (
    <div
      data-testid="turn-footer"
      class="mx-auto mt-6 flex w-full max-w-(--container-composer) flex-col self-center px-2"
    >
      {props.children}
    </div>
  );
}

export interface FinishedTurnProps {
  items: StreamItem[];
  timing?: TurnTime;
  outcome?: TurnFooterHost["outcome"];
  /** Where the turn's answer is in `items`. */
  startIndex: number;
  /** Whether the Host forks at a timeline position. */
  supportsTimelineCursor: boolean;
  onForkAssistantTurn?: TurnForkHandler;
  /** Forks the session as it stands at its last finished turn, for agents without per-turn fork. */
  onForkTail?: RunningForkHandler;
}

function finishedFooter(props: Accessor<FinishedTurnProps>): Accessor<FinishedProps> {
  return () => {
    const {
      items,
      startIndex,
      timing,
      outcome,
      supportsTimelineCursor,
      onForkAssistantTurn,
      onForkTail,
    } = props();
    const boundary = onForkAssistantTurn
      ? forkBoundaryAt(items, startIndex, supportsTimelineCursor)
      : undefined;
    const onFork: RunningForkHandler | undefined =
      boundary && onForkAssistantTurn
        ? (target) => onForkAssistantTurn({ target, boundary })
        : onForkTail;
    return {
      answer:
        items[startIndex]?.kind === "assistant_message"
          ? () => assistantResponseText(items, startIndex)
          : undefined,
      completedAt: timing?.endedAt,
      durationMs: timing?.workedMs,
      outcome,
      onFork,
    };
  };
}

/** A finished turn's footer row, under the turn's last row. */
export function CompletedTurnFooterRow(props: Accessor<FinishedTurnProps>): Child {
  return (
    <Row>
      <Slot>{Finished(finishedFooter(props))}</Slot>
    </Row>
  );
}

export interface TurnFooterProps {
  running: boolean;
  /** When the running turn started, where known. */
  since: Date | null;
  retry?: AgentTurnRetry | null;
  status?: AgentTurnStatus | null;
  /** The last finished turn, whose footer shows while none runs. */
  host: TurnFooterHost | null;
  supportsTimelineCursor: boolean;
  onForkAssistantTurn?: TurnForkHandler;
  /** Forks the session from its end when the Host does not support forking earlier turns. */
  onForkTail?: RunningForkHandler;
  onForkInFlightTurn?: RunningForkHandler;
}

/** The footer under the conversation: the working mark while a turn runs, else the last turn's. */
export function TurnFooter(props: Accessor<TurnFooterProps>): Child {
  const running = computed(() => props().running);
  const finished = computed(() => props().host !== null);
  return () => {
    if (running())
      return untrack(() => (
        <Row>
          <Slot testID="turn-working-indicator" label={text("message.status.agentRunning")}>
            {Working(() => {
              const { since, retry, status, onForkInFlightTurn } = props();
              return {
                since,
                retry: retry ?? null,
                status: status ?? null,
                onFork: onForkInFlightTurn,
              };
            })}
          </Slot>
        </Row>
      ));
    if (!finished()) return null;
    return untrack(() =>
      CompletedTurnFooterRow(() => {
        const { host, supportsTimelineCursor, onForkAssistantTurn, onForkTail } = props();
        const { items = [], timing, startIndex = 0 } = host ?? {};
        return {
          items,
          timing,
          startIndex,
          supportsTimelineCursor,
          onForkAssistantTurn,
          onForkTail,
        };
      }),
    );
  };
}
