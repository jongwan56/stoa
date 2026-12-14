import { text } from "@stoa/agent-core/i18n/text";
import { STATE_MARK } from "@stoa/agent-core/ui-tokens";
import type { SidebarStateBucket } from "@stoa/agent-core/utils/sidebar-agent-state";
import type { Child } from "@stoa/view";
import { CircleAlert } from "@/ui/icons";
import { type Backdrop, backdropPaint, ringOutset, StatusRing } from "./status-ring";

/** How far past the icon's bottom-right corner each mark sits, in px. */
const DOT_OUTSET = -2;
const ALERT_OUTSET = -3;
const RING_OUTSET = ringOutset(DOT_OUTSET, STATE_MARK.edgedDot);

/** A finished Agent's dot: `danger` when it failed, `success` when it finished unread. */
const FINISHED: Partial<Record<SidebarStateBucket, string>> = {
  failed: "var(--danger)",
  attention: "var(--success)",
};

const corner = (outset: number) => ({ right: `${outset}px`, bottom: `${outset}px` });

export interface StatusMarksProps {
  state: SidebarStateBucket | null;
  /** The surface the icon sits on, which the marks are cut out of. */
  backdrop: Backdrop;
}

/**
 * The mark an Agent's state puts on the bottom-right corner of its icon, positioned against the
 * icon's box: the running ring, which assistive technology hears as "Agent running" progress; a dot
 * for a failed or unread finished Agent, kept apart from the icon by a 1px edge of the backdrop; or
 * a warning circle while it waits for an answer.
 */
export function StatusMarks(props: StatusMarksProps): Child {
  const { state, backdrop } = props;
  if (state === "running")
    return (
      <div
        role="progressbar"
        aria-label={text("message.status.agentRunning")}
        class="absolute"
        style={corner(RING_OUTSET)}
      >
        <StatusRing backdrop={backdrop} />
      </div>
    );
  if (state === "needs_input")
    return (
      <div class="absolute flex" style={corner(ALERT_OUTSET)}>
        <CircleAlert size={STATE_MARK.alert} color="var(--surface)" fill="var(--warning)" />
      </div>
    );
  const color = state ? FINISHED[state] : undefined;
  if (!color) return null;
  const dot = `${STATE_MARK.edgedDot}px`;
  return (
    <div
      class="absolute rounded-full p-px"
      style={{ ...corner(DOT_OUTSET), width: dot, height: dot, ...backdropPaint(backdrop) }}
    >
      <div class="size-full rounded-full" style={{ "background-color": color }} />
    </div>
  );
}

/** The box an Agent's icon and its state marks share, `size` px square. */
export function statusIconBox(size: number) {
  return {
    class: "relative flex shrink-0 items-center justify-center",
    style: { width: `${size}px`, height: `${size}px` },
  };
}

/** An Agent's icon with its state marked on the bottom-right corner ({@link StatusMarks}). */
export function StatusIcon(props: StatusMarksProps & { size?: number; children: Child }): Child {
  return (
    <div {...statusIconBox(props.size ?? 14)}>
      {props.children}
      <StatusMarks state={props.state} backdrop={props.backdrop} />
    </div>
  );
}
