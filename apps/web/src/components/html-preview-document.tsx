import { Capacitor } from "@capacitor/core";
import type { StoaDaemonClient } from "@stoa/agent-core/client";
import { hostFileRead, normalizeHostFilePath } from "@stoa/agent-core/host-file-location";
import { type Accessor, type Child, effect, onCleanup, Show, signal } from "@stoa/view";
import { text } from "@/i18n/text";
import { HTML_PREVIEW_TITLE } from "@/lib/app-labels";
import { nativeEnvironment } from "@/native-bridge";
import { Alert } from "@/ui/alert";
import { messageOf } from "../workspace-shell/error-message";

const MAX_HTML_BYTES = 6 * 1024 * 1024;

/** Reads the current document on navigation or reload and hands it to the app's sandbox loader. */
export function HtmlPreviewDocument(props: {
  path: Accessor<string>;
  revision: Accessor<number>;
  cwd: string;
  client: StoaDaemonClient;
  nativePreview?: {
    show(html: string): Promise<void>;
    anchor(element: HTMLElement): void;
  };
}): Child {
  const android = Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
  const isolated = signal<boolean | null>(android ? null : true);
  if (android)
    void nativeEnvironment().then(
      (shell) => isolated.set(Boolean(shell?.capabilities.includes("previewFrameV1"))),
      () => isolated.set(false),
    );
  const frameState = signal<"loading" | "ready" | "failed">("loading");
  const pending = signal(true);
  const error = signal<string | null>(null);
  const result = signal<{ html: string; omitted: boolean } | null>(null);
  let frame: HTMLIFrameElement | undefined;
  let previousPath: string | undefined;

  effect(() => {
    if (!isolated()) return;
    const path = props.path();
    if (path !== previousPath) {
      previousPath = path;
      result.set(null);
      frame?.contentWindow?.postMessage(
        { type: "stoa:html-preview", html: "" },
        window.location.origin,
      );
    }
    props.revision();
    const normalized = normalizeHostFilePath(path, true);
    const directory = normalized?.slice(0, normalized.lastIndexOf("/") + 1);
    const target = hostFileRead(path, props.cwd);
    if (!directory || !target) {
      pending.set(false);
      error.set(text("previews.html.locationUnknown"));
      return;
    }

    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    pending.set(true);
    error.set(null);
    void (async () => {
      const { buildHtmlDocument } = await import("../agent/files/html-document");
      if (cancelled) return;
      const file = await props.client.readFile(target.cwd, target.path, MAX_HTML_BYTES);
      if (cancelled) return;
      if (file.kind !== "text") throw new Error(text("previews.html.notText"));
      const document = await buildHtmlDocument(
        new TextDecoder().decode(file.bytes),
        directory,
        props.client,
        props.nativePreview ? "native" : "srcdoc",
      );
      if (cancelled) return;
      if (props.nativePreview) await props.nativePreview.show(document.html);
      if (!cancelled) result.set(document);
    })()
      .catch((reason: unknown) => {
        if (!cancelled) error.set(messageOf(reason));
      })
      .finally(() => {
        if (!cancelled) pending.set(false);
      });
  });

  effect(() => {
    const document = result();
    if (!props.nativePreview && frameState() === "ready" && document)
      frame?.contentWindow?.postMessage(
        { type: "stoa:html-preview", html: document.html },
        window.location.origin,
      );
  });

  return (
    <div class="flex min-h-0 flex-1 flex-col">
      {() =>
        isolated() === false ? (
          <p class="p-3 text-control text-muted-foreground" role="status">
            {text("previews.html.updateAndroid")}
          </p>
        ) : error() || frameState() === "failed" ? (
          <Alert class="m-3">{() => error() ?? text("previews.html.loadFailed")}</Alert>
        ) : (pending() || (!props.nativePreview && frameState() === "loading")) && !result() ? (
          <p class="p-3 text-control text-muted-foreground" role="status">
            {text("previews.html.loading")}
          </p>
        ) : result()?.omitted ? (
          <p class="px-3 py-2 text-caption text-muted-foreground" role="status">
            {text("previews.html.someFilesMissing")}
          </p>
        ) : null
      }
      {props.nativePreview ? (
        <Show when={() => result() && !error()}>
          <div
            data-slot="native-browser-viewport"
            class="min-h-0 w-full flex-1 bg-white"
            ref={props.nativePreview.anchor}
          />
        </Show>
      ) : null}
      <Show when={() => isolated() && !props.nativePreview}>
        <iframe
          title={HTML_PREVIEW_TITLE}
          src="/html-preview-frame.html"
          class="min-h-0 w-full flex-1 border-0 bg-white"
          ref={(element) => {
            frame = element;
          }}
          onLoad={(event) => {
            frameState.set(
              event.currentTarget.contentDocument?.getElementById("artifact") ? "ready" : "failed",
            );
          }}
          referrerPolicy="no-referrer"
        />
      </Show>
    </div>
  );
}
