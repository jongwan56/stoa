import { providerSnapshotIcons } from "@stoa/agent-core/data/provider-icons";
import type { Child } from "@stoa/view";
import { Bot } from "@/ui/icons";
import { providerIcon, providerMarkId } from "../../components/provider-icon";
import { hasProviderLogo } from "../../components/provider-logos";
import { SvgMarkup } from "./svg-markup";

/** Providers whose mark Stoa draws itself, even when their Host reports one. */
const OWN_MARKS = new Set(["copilot", "kiro", "minimax"]);

/** The SVG a Host reported for `provider`, which draws instead of Stoa's mark. */
export function reportedMark(provider: string, serverId?: string | null): string | undefined {
  return serverId ? providerSnapshotIcons().get(serverId)?.get(provider) : undefined;
}

export interface ProviderMarkProps {
  provider: string;
  size: number;
  color: string;
  /** The SVG the provider's Host reported for it. */
  svg?: string;
  /** Draws a product logo in `color` instead of its own colors. */
  monochrome?: boolean;
}

/**
 * A provider's mark: the SVG its Host reported, unless Stoa draws that provider itself; else
 * Stoa's glyph or initials for it; else a robot.
 */
export function ProviderMark(props: ProviderMarkProps): Child {
  const id = providerMarkId(props.provider);
  if (props.svg && !hasProviderLogo(id) && !OWN_MARKS.has(id))
    return <SvgMarkup markup={props.svg} size={props.size} color={props.color} />;
  const mark = providerIcon({ provider: id, size: props.size, monochrome: props.monochrome });
  if (!mark) return <Bot size={props.size} color={props.color} />;
  mark.setAttribute("color", props.color);
  return mark;
}

/** {@link ProviderMark} for a provider on a Host, following the marks the Host reports. */
export function HostProviderMark(
  props: Omit<ProviderMarkProps, "svg"> & { serverId?: string | null },
): Child {
  return () => <ProviderMark {...props} svg={reportedMark(props.provider, props.serverId)} />;
}
