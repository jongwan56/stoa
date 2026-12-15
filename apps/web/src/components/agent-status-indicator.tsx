import { type Child, computed, type MaybeAccessor, read } from "@stoa/view";
import { text as localized } from "@/i18n/text";
import { Hint } from "@/ui/hint";
import { type Icon, icon } from "@/ui/icon";
import { mediaQuery } from "@/ui/media";
import { rotateRing } from "@/ui/rotate-ring";
import {
  agentStatusLabel,
  awaitsHandling,
  backgroundStatusText,
  completionStatusText,
  groupAgentStatuses,
  isOutcome,
  outcomeStatusText,
  quietOutcome,
  unreadBackgroundWait,
  type VisibleAgentPaneStatus,
  visibleAgentStatus,
  waitsOnBackground,
  waitsOnSubagent,
} from "../agent-status";
import type { AgentBackgroundTask, AgentTurnState } from "../generated/v3-server-message.schema";
import { cn } from "../lib/utils";
import { trackSidebarSpinner } from "../spinner-diagnostics";

const SPINNER_PERIOD_MS = 1000;
const BACKGROUND_SPINNER_PERIOD_MS = 6000;

/** What an Agent Pane's status says; each field may follow the Pane as it changes. */
export interface AgentStatusFields {
  state: MaybeAccessor<AgentTurnState | null | undefined>;
  read?: MaybeAccessor<boolean | undefined>;
  handled?: MaybeAccessor<boolean | undefined>;
  pendingQuestion?: MaybeAccessor<boolean | undefined>;
  backgroundTasks?: MaybeAccessor<readonly AgentBackgroundTask[] | undefined>;
}

// Unified r=9, stroke-width=2 status ring glyphs so every Agent state shares one optical diameter
// and weight across sidebar rows (12px), tab clusters (12px), pane headers (13px), and prompt headings (16px).
export const PendingQuestionIcon = icon("agent-status-icon agent-status-question", [
  ["circle", { cx: "12", cy: "12", r: "9" }],
  ["path", { d: "M 9.6 9.5 a 2.5 2.5 0 0 1 4.8 0.8 c 0 1.5 -2.4 2.1 -2.4 2.1" }],
  ["circle", { cx: "12", cy: "16.2", r: "0.9", fill: "currentColor", stroke: "none" }],
]);

const RunningRing = icon("agent-status-icon agent-status-running", [
  ["path", { d: "M 12 3 A 9 9 0 1 1 3 12" }],
]);

const SubagentRing = icon("agent-status-icon agent-status-subagent", [
  ["path", { d: "M 12 3 A 9 9 0 1 1 3 12", "stroke-dasharray": "3.4 4.4" }],
]);

const BackgroundRing = icon("agent-status-icon agent-status-background", [
  ["circle", { cx: "12", cy: "12", r: "9", "stroke-dasharray": "3.4 3.67" }],
]);

const CenterDot = icon("agent-status-dot", [
  ["circle", { cx: "12", cy: "12", r: "4.2", fill: "currentColor", stroke: "none" }],
]);

// Rotate the outer SVG so WebKit can composite it without repainting its paths.
// The separate unread dot stays still, including at fractional display scales.
function withUnreadDot(Ring: Icon, className: string): Icon {
  return (props) => (
    <span class="relative inline-flex">
      <Ring ref={props.ref} class={className} />
      <CenterDot class="absolute inset-0" />
    </span>
  );
}

const UnreadBackgroundRing = withUnreadDot(BackgroundRing, "agent-status-background-unread");
const UnreadSubagentRing = withUnreadDot(SubagentRing, "agent-status-subagent-unread");

const UnreadRing = icon("agent-status-icon agent-status-unread", [
  ["circle", { cx: "12", cy: "12", r: "9" }],
  ["circle", { cx: "12", cy: "12", r: "4.2", fill: "currentColor", stroke: "none" }],
]);

const ReadRing = icon("agent-status-icon agent-status-read", [
  ["circle", { cx: "12", cy: "12", r: "9" }],
]);

const FailedRing = icon("agent-status-icon agent-status-failed", [
  ["circle", { cx: "12", cy: "12", r: "9" }],
  ["line", { x1: "12", y1: "7.8", x2: "12", y2: "12.8" }],
  ["circle", { cx: "12", cy: "16.2", r: "0.9", fill: "currentColor", stroke: "none" }],
]);

const InterruptedRing = icon("agent-status-icon agent-status-interrupted", [
  ["circle", { cx: "12", cy: "12", r: "9" }],
  ["line", { x1: "9.8", y1: "8.8", x2: "9.8", y2: "15.2" }],
  ["line", { x1: "14.2", y1: "8.8", x2: "14.2", y2: "15.2" }],
]);

const RecoveringRing = icon("agent-status-icon agent-status-recovering", [
  ["path", { d: "M 3 12 A 9 9 0 0 1 18.89 6.21" }],
  ["path", { d: "M 18.89 2.81 V 6.21 H 15.49" }],
  ["path", { d: "M 21 12 A 9 9 0 0 1 5.11 17.79" }],
  ["path", { d: "M 5.11 21.19 V 17.79 H 8.51" }],
]);

const icons = {
  BackgroundRing,
  UnreadBackgroundRing,
  SubagentRing,
  UnreadSubagentRing,
  PendingQuestionIcon,
  ReadRing,
  UnreadRing,
  FailedRing,
  InterruptedRing,
  RunningRing,
  RecoveringRing,
} as const;

export function AgentStatusIndicator(
  props: AgentStatusFields & { label?: boolean; live?: boolean; sidebar?: boolean; class?: string },
): Child {
  const reducedMotion = mediaQuery("(prefers-reduced-motion: reduce)");
  const model = computed(
    () => {
      const state = read(props.state);
      const isRead = read(props.read) ?? false;
      const handled = read(props.handled) ?? false;
      const pendingQuestion = read(props.pendingQuestion) ?? false;
      const backgroundTasks = read(props.backgroundTasks);
      // A completion or an idle Agent whose provider still runs work it will wake for.
      const background =
        !pendingQuestion && waitsOnBackground({ state, read: isRead, backgroundTasks });
      const subagent = background && waitsOnSubagent({ state, read: isRead, backgroundTasks });
      const unreadBackground =
        background && unreadBackgroundWait({ state, read: isRead, backgroundTasks });
      const visible = background ? state : visibleAgentStatus(state);
      if (!visible || quietOutcome({ state, read: isRead, handled, backgroundTasks })) return null;
      const question = pendingQuestion && visible === "running";
      const completed = visible === "completed" && !background;
      // Turn footers (`label`) display historical failed/interrupted turns without read state.
      const historicalOutcome = Boolean(props.label) && isOutcome(visible) && !completed;
      const text = background
        ? backgroundStatusText(backgroundTasks, { unread: unreadBackground })
        : question
          ? localized("connection.agentStatus.question")
          : historicalOutcome
            ? agentStatusLabel(visible)
            : completed
              ? completionStatusText({ read: isRead, handled })
              : isOutcome(visible)
                ? outcomeStatusText(visible, { read: isRead, handled })
                : agentStatusLabel(visible);
      const icon: keyof typeof icons = background
        ? subagent
          ? unreadBackground
            ? "UnreadSubagentRing"
            : "SubagentRing"
          : unreadBackground
            ? "UnreadBackgroundRing"
            : "BackgroundRing"
        : question
          ? "PendingQuestionIcon"
          : completed
            ? isRead
              ? "ReadRing"
              : "UnreadRing"
            : visible === "failed"
              ? "FailedRing"
              : visible === "interrupted"
                ? "InterruptedRing"
                : visible === "recovering"
                  ? "RecoveringRing"
                  : "RunningRing";
      const spinning = !background && !question && visible === "running";
      const spinPeriodMs = reducedMotion()
        ? 0
        : spinning || subagent
          ? SPINNER_PERIOD_MS
          : background
            ? BACKGROUND_SPINNER_PERIOD_MS
            : 0;
      const readOutcome = !historicalOutcome && isOutcome(visible) && isRead && !background;
      const classes = cn(
        "agent-runtime-status inline-flex w-max min-w-3.5 flex-none items-center justify-center gap-1 whitespace-nowrap text-caption font-medium text-muted-foreground [&_svg]:size-[13px] [&_svg]:stroke-[2]",
        // Subagents spin in primary like active turns; other background waits are primary while unread and mute once read.
        background
          ? subagent
            ? unreadBackground
              ? "background subagent unread text-primary"
              : "background subagent text-primary"
            : unreadBackground
              ? "background unread text-primary"
              : "background"
          : visible,
        question && "question text-warning",
        props.label ? "with-label" : "icon-only",
        spinning && "text-primary [&_svg]:motion-reduce:hidden",
        // Unread completions show a primary ring+dot; read-but-unhandled completions drop the center dot and mute to a hollow ring.
        completed && (isRead ? "text-muted-foreground" : "unread text-primary"),
        visible === "failed" && (readOutcome ? "text-muted-foreground" : "text-destructive"),
        visible === "interrupted" && (readOutcome ? "text-muted-foreground" : "text-warning"),
        props.class ?? "",
      );
      return { text, icon, spinning, spinPeriodMs, classes };
    },
    {
      equals: (a, b) =>
        a === b ||
        (a !== null &&
          b !== null &&
          a.text === b.text &&
          a.icon === b.icon &&
          a.spinning === b.spinning &&
          a.spinPeriodMs === b.spinPeriodMs &&
          a.classes === b.classes),
    },
  );
  const shown = computed(() => model() !== null);
  const iconKey = computed(() => {
    const current = model();
    return current ? `${current.icon}:${current.spinPeriodMs}` : "";
  });
  const text = () => model()?.text ?? "";
  return () =>
    shown() ? (
      <Hint text={text}>
        {(trigger) => (
          <span
            ref={trigger.ref}
            class={() => model()?.classes ?? ""}
            role={props.live ? "status" : undefined}
            aria-live={props.live ? "polite" : undefined}
          >
            {() => {
              if (!iconKey()) return null;
              const current = model.peek();
              if (!current) return null;
              const IconView: Icon = icons[current.icon];
              if (!current.spinPeriodMs) return <IconView />;
              if (props.sidebar && current.spinning) {
                // Keep the SVG static inside the rotating HTML box, as in StatusRing.
                return (
                  <span
                    class="inline-flex"
                    ref={(element) => {
                      const spin = rotateRing(element, current.spinPeriodMs);
                      if (spin) trackSidebarSpinner(element, spin);
                    }}
                  >
                    <IconView />
                  </span>
                );
              }
              return <IconView ref={(element) => rotateRing(element, current.spinPeriodMs)} />;
            }}
            {props.label ? (
              <span>{text}</span>
            ) : (
              <span class="sr-only">
                {() => localized("connection.agentStatus.agent", { status: text() })}
              </span>
            )}
          </span>
        )}
      </Hint>
    ) : null;
}

export function AgentStatusCluster(props: {
  statuses: MaybeAccessor<readonly VisibleAgentPaneStatus[]>;
  limit?: number;
  class?: string;
}): Child {
  const limit = props.limit ?? 6;
  const statuses = computed(() => read(props.statuses), {
    equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  });
  return () => {
    const list = statuses();
    if (list.length === 0) return null;
    const groups = groupAgentStatuses(list);
    const shown = groups.slice(0, limit);
    const remaining = groups
      .slice(limit)
      .reduce((count, group) => count + group.statuses.length, 0);
    const question = (status: VisibleAgentPaneStatus) =>
      Boolean(status.pendingQuestion) && status.state === "running";
    const background = (status: VisibleAgentPaneStatus) =>
      !status.pendingQuestion && waitsOnBackground(status);
    const counts = list.reduce<Partial<Record<AgentTurnState, number>>>((result, status) => {
      if (question(status) || background(status)) return result;
      result[status.state] = (result[status.state] ?? 0) + 1;
      return result;
    }, {});
    const questionCount = list.filter(question).length;
    const backgroundCount = list.filter(background).length;
    const outcomes = list.filter((status) => isOutcome(status.state));
    // An unread outcome counts as unread whether or not its agent still waits on background work.
    const unread = outcomes.filter((status) => !status.read).length;
    const waiting = outcomes.filter((status) => awaitsHandling(status)).length;
    const summary = [
      ...(questionCount
        ? [localized("connection.agentStatus.cluster.questions", { count: questionCount })]
        : []),
      ...(backgroundCount
        ? [localized("connection.agentStatus.cluster.background", { count: backgroundCount })]
        : []),
      ...Object.entries(counts).map(([state, count]) =>
        localized("connection.agentStatus.cluster.state", {
          status: agentStatusLabel(state as AgentTurnState),
          count,
        }),
      ),
    ].join(", ");
    return (
      <span
        class={cn("agent-status-cluster inline-flex min-w-0 flex-none items-center", props.class)}
        role="img"
        aria-label={
          waiting
            ? localized("connection.agentStatus.cluster.labelAwaiting", {
                count: list.length,
                summary,
                unread,
                waiting,
              })
            : localized("connection.agentStatus.cluster.label", {
                count: list.length,
                summary,
                unread,
              })
        }
      >
        <span class="flex items-center gap-1" aria-hidden="true">
          {shown.map((group) => (
            <span class="inline-flex items-center">
              <AgentStatusIndicator
                state={group.state}
                read={group.read}
                pendingQuestion={group.pendingQuestion}
                backgroundTasks={group.backgroundTasks}
                class="grid size-4 min-w-4 place-items-center [&_svg]:size-3"
              />
              {group.statuses.length > 1 ? (
                <span class="text-caption text-muted-foreground tabular-nums">
                  {group.statuses.length}
                </span>
              ) : null}
            </span>
          ))}
        </span>
        {remaining > 0 ? (
          <span
            class="relative ml-1 grid h-[18px] min-w-[18px] place-items-center rounded-full bg-surface-muted px-1 text-meta font-medium tabular-nums text-muted-foreground"
            aria-hidden="true"
          >
            +{remaining}
          </span>
        ) : null}
      </span>
    );
  };
}
