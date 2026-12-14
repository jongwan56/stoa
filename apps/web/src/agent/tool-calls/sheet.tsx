import type { ToolCallGlyph } from "@stoa/agent-core/utils/tool-call-icon-name";
import type { ToolCallDetail } from "@stoa/agent-protocol/agent-types";
import { type Child, computed, Show, signal } from "@stoa/view";
import { TOOL_CALL_GLYPHS } from "../icons/tool-call-icon";
import { BottomSheet } from "../overlays/sheet";
import { CallDetails } from "./call-details";

/** A call as its sheet shows it: its name beside its icon, over its details. */
export interface SheetCall {
  name: string;
  icon: ToolCallGlyph;
  detail?: ToolCallDetail;
  error?: string;
  loading?: boolean;
}

/** The conversation's one sheet for tool calls: the call it shows and whether it is open. */
export interface CallSheet {
  readonly call: () => SheetCall | null;
  readonly open: () => boolean;
  show(call: SheetCall): void;
  hide(): void;
}

export function createCallSheet(): CallSheet {
  const call = signal<SheetCall | null>(null);
  const open = signal(false);
  return {
    call,
    open,
    show(next) {
      call.set(next);
      open.set(true);
    },
    hide: () => open.set(false),
  };
}

/** Its sheet opens at 60% of the screen and is dragged up to 95%. */
const HEIGHTS = ["60%", "95%"];

/**
 * A tool call's details in a sheet, where phone-sized screens show them instead of under the call's
 * row. The sheet keeps showing its call until it has finished leaving.
 */
export function CallSheetView(props: { sheet: CallSheet }): Child {
  const { sheet } = props;
  const icon = computed(() => sheet.call()?.icon);
  return (
    <BottomSheet
      open={sheet.open}
      onClose={sheet.hide}
      title={() => sheet.call()?.name ?? ""}
      leading={() => {
        const name = icon();
        const Glyph = name ? TOOL_CALL_GLYPHS[name] : undefined;
        return Glyph ? <Glyph size={20} /> : null;
      }}
      snapPoints={HEIGHTS}
    >
      <Show when={sheet.call}>
        {(call) =>
          CallDetails(() => ({
            detail: call().detail,
            error: call().error,
            loading: call().loading,
            fill: true,
          }))
        }
      </Show>
    </BottomSheet>
  );
}
