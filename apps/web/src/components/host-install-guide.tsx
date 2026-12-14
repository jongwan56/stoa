import { type Child, onCleanup, Show, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";
import {
  daemonInstallCommand,
  hostReleasePlatforms,
  hostReleaseUrl,
  reportedHostPlatform,
} from "../releases";
import { CopyCommand } from "./copy-command";

type BrowserHints = {
  getHighEntropyValues(keys: string[]): Promise<{ architecture?: string; bitness?: string }>;
};

export function HostInstallGuide(): Child {
  const { userAgent, platform: browserPlatform, maxTouchPoints } = navigator;
  const platform = signal(
    reportedHostPlatform(userAgent, browserPlatform, undefined, maxTouchPoints),
  );
  const hints = (navigator as Navigator & { userAgentData?: BrowserHints }).userAgentData;
  let useReportedPlatform = true;
  onCleanup(() => {
    useReportedPlatform = false;
  });
  if (hints) {
    void hints.getHighEntropyValues(["architecture", "bitness"]).then(
      (values) => {
        if (useReportedPlatform)
          platform.set(reportedHostPlatform(userAgent, browserPlatform, values, maxTouchPoints));
      },
      () => {},
    );
  }
  const origin = window.location.origin;
  return (
    <div class="grid min-w-0 gap-3 text-left">
      <div class="grid gap-2">
        <p class="text-meta font-semibold text-muted-foreground">{text("hosts.install.title")}</p>
        <Select
          items={hostReleasePlatforms}
          value={platform}
          onValueChange={(value) => {
            useReportedPlatform = false;
            platform.set(value);
          }}
        >
          <SelectTrigger aria-label={text("hosts.install.platform")} class="w-full min-h-11">
            <SelectValue placeholder={text("hosts.install.choosePlatform")} />
          </SelectTrigger>
          <SelectContent align="start">
            {hostReleasePlatforms.map(({ value, label }) => (
              <SelectItem value={value}>{label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <Show when={platform}>
        {(selected) => (
          <>
            <CopyCommand
              command={() => {
                const platform = selected();
                return daemonInstallCommand(hostReleaseUrl(origin, platform), origin, platform);
              }}
              label={text("hosts.install.copyInstall")}
            />
            <CopyCommand
              command={() =>
                selected() === "windows-x64" ? ".\\stoa.exe daemon pair" : "./stoa daemon pair"
              }
              label={text("hosts.install.copyPair")}
            />
          </>
        )}
      </Show>
    </div>
  );
}
