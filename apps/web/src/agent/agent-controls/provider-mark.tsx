import { type Child, type MaybeAccessor, read } from "@stoa/view";
import { cn } from "@/lib/utils";
import type { Icon, IconProps } from "@/ui/icon";
import { HostProviderMark } from "../icons/provider-icon";

/**
 * A provider's mark as an icon of the controls, at the size asked in the text color around it,
 * following the provider chosen and the marks its Host reports.
 */
export function providerIcon(provider: () => string, serverId: () => string | null): Icon {
  return (glyph: IconProps) => () => (
    <HostProviderMark
      provider={provider()}
      serverId={serverId()}
      size={glyph.size ?? 16}
      color="currentColor"
      monochrome
    />
  );
}

/** A provider's mark in the model pickers, in its box: muted, or in the foreground in a title. */
export function ProviderMark(props: {
  provider: MaybeAccessor<string>;
  serverId: MaybeAccessor<string | null>;
  size: MaybeAccessor<number>;
  tone?: "muted" | "foreground";
}): Child {
  const Mark = providerIcon(
    () => read(props.provider),
    () => read(props.serverId),
  );
  return (
    <span
      aria-hidden="true"
      class={cn(
        "flex shrink-0 items-center justify-center",
        props.tone === "foreground" ? "text-foreground" : "text-muted-foreground",
      )}
    >
      {() => <Mark size={read(props.size)} />}
    </span>
  );
}
