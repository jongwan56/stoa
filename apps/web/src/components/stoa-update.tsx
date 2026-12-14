import {
  type Accessor,
  type Child,
  computed,
  type MaybeAccessor,
  read,
  signal,
  untrack,
} from "@stoa/view";
import { text } from "@/i18n/text";
import { Button } from "@/ui/button";
import { IconButton } from "@/ui/icon-button";
import { CircleFadingArrowUp, RefreshCw } from "@/ui/icons";
import { Tooltip } from "@/ui/tooltip";
import { cn } from "../lib/utils";
import type { InstalledApp, ReleaseDownload } from "../releases";
import { type BuildVersion, type Versions, WEB_BUILD, webBuildChanged } from "../versions";
import { reloadNeeded } from "../web-update";
import { AppUpdateDialog } from "./app-releases";
import { WebUpdateDialog } from "./version-info";

/** The one update Stoa offers on this screen, the most pressing first: a page that must reload
 * before it works again, a newer release the installed app can install itself (which brings the
 * current Web with it), then a newer Web. */
export type StoaUpdate =
  | { kind: "reload" }
  | { kind: "app"; app: InstalledApp; release: ReleaseDownload }
  | { kind: "web"; deployed: BuildVersion | null };

export function stoaUpdate(
  versions: Accessor<Versions | null>,
  app: Accessor<InstalledApp | null>,
  appRelease: Accessor<ReleaseDownload | null>,
): Accessor<StoaUpdate | null> {
  return computed(
    (): StoaUpdate | null => {
      if (reloadNeeded()) return { kind: "reload" };
      const installed = app();
      const release = appRelease();
      if (installed && release) return { kind: "app", app: installed, release };
      const deployed = versions()?.web ?? null;
      return webBuildChanged(WEB_BUILD, deployed) ? { kind: "web", deployed } : null;
    },
    { equals: (left, right) => JSON.stringify(left) === JSON.stringify(right) },
  );
}

/** Only the reload a page needs before it works again, for a page that offers no other update. */
export const reloadUpdate: Accessor<StoaUpdate | null> = () =>
  reloadNeeded() ? { kind: "reload" } : null;

/**
 * The footer's update action, shown only while there is one: a Reload button when the page
 * must reload, otherwise an icon whose tooltip names the version. Each asks before it applies.
 * In the workspace drawer it takes the drawer's 44px touch size.
 */
export function StoaUpdateButton(props: {
  update: MaybeAccessor<StoaUpdate | null>;
  drawer?: boolean;
}): Child {
  const update = computed(() => read(props.update), {
    equals: (left, right) => JSON.stringify(left) === JSON.stringify(right),
  });
  return () => {
    const current = update();
    return current
      ? untrack(() => <UpdateAction update={current} drawer={props.drawer ?? false} />)
      : null;
  };
}

function UpdateAction(props: { update: StoaUpdate; drawer: boolean }): Child {
  const { update, drawer } = props;
  const open = signal(false);
  if (update.kind === "reload")
    return (
      <>
        <Tooltip content={text("versions.stoaUpdate.reloadTooltip")}>
          {(trigger) => (
            <Button
              ref={trigger.ref}
              variant="secondary"
              size={drawer ? "lg" : "sm"}
              class="stoa-update"
              onClick={() => open.set(true)}
            >
              <RefreshCw class="text-primary" />
              {text("versions.stoaUpdate.reload")}
            </Button>
          )}
        </Tooltip>
        <WebUpdateDialog open={open} onOpenChange={open.set} />
      </>
    );
  const label =
    update.kind === "app"
      ? text("versions.stoaUpdate.appReady", { version: update.release.version })
      : update.deployed
        ? text("versions.stoaUpdate.webReady", { version: update.deployed.version })
        : text("versions.stoaUpdate.webReadyUnknown");
  return (
    <>
      <IconButton
        label={label}
        tooltip={!drawer}
        class={cn(
          "stoa-update text-primary hover:text-primary",
          drawer && "size-11 [&_svg]:size-5",
        )}
        onClick={() => open.set(true)}
      >
        <CircleFadingArrowUp />
      </IconButton>
      {update.kind === "app" ? (
        <AppUpdateDialog
          app={update.app}
          release={update.release}
          open={open}
          onOpenChange={open.set}
        />
      ) : (
        <WebUpdateDialog open={open} onOpenChange={open.set} />
      )}
    </>
  );
}
