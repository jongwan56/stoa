import { Capacitor } from "@capacitor/core";
import { hostFileRead } from "@stoa/agent-core/host-file-location";
import { text } from "@stoa/agent-core/i18n/text";
import { type Accessor, type Child, effect, onCleanup, Show, signal, untrack } from "@stoa/view";
import { nativeEnvironment } from "@/native-bridge";
import type { ImageContext } from "./images";

const MAX_VISUALIZATION_BYTES = 1024 * 1024;

/** Loads a Visualize fragment through this Pane's existing Host file access. */
export function InlineVisualization(props: {
  path: Accessor<string>;
  host: Accessor<ImageContext>;
}): Child {
  const android = Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
  const supported = signal<boolean | null>(android ? null : true);
  if (android)
    void nativeEnvironment().then(
      (shell) => supported.set(Boolean(shell?.capabilities.includes("previewFrameV1"))),
      () => supported.set(false),
    );
  const html = signal<string | null>(null);
  const unavailable = signal(false);

  effect(() => {
    const support = supported();
    const { client, workspaceRoot } = props.host();
    const target = hostFileRead(props.path(), workspaceRoot);
    html.set(null);
    unavailable.set(support === false || !client || !target);
    if (!support || !client || !target) return;

    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    void client.readFile(target.cwd, target.path, MAX_VISUALIZATION_BYTES).then(
      (file) => {
        if (cancelled) return;
        if (file.kind !== "text" || file.size > MAX_VISUALIZATION_BYTES || !file.bytes.length) {
          unavailable.set(true);
          return;
        }
        html.set(new TextDecoder().decode(file.bytes));
      },
      () => {
        if (!cancelled) unavailable.set(true);
      },
    );
  });

  return (
    <Show
      when={() => html() !== null && !unavailable()}
      fallback={
        <p class="text-ui text-muted-foreground" role="status">
          {() =>
            text(
              unavailable()
                ? "message.markdown.visualizationUnavailable"
                : "message.markdown.visualizationLoading",
            )
          }
        </p>
      }
    >
      <iframe
        title={text("message.markdown.visualization")}
        src="/visualization-frame.html"
        class="block h-96 w-full rounded-md border border-border bg-surface"
        loading="lazy"
        referrerPolicy="no-referrer"
        onLoad={(event) => {
          const frame = event.currentTarget;
          if (!frame.contentDocument?.getElementById("visualization")) {
            unavailable.set(true);
            return;
          }
          frame.contentWindow?.postMessage(
            { type: "stoa:visualization", html: untrack(html) },
            window.location.origin,
          );
        }}
      />
    </Show>
  );
}
