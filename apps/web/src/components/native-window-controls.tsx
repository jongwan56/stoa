import { type Child, onCleanup, Show, signal } from "@stoa/view";
import { nativeEnvironment } from "../native-bridge";

/** The macOS app's drag strip along the top of screens without the app shell. Windows draws its
 * caption controls natively and takes drag regions from the page's `app-region`. */
export function NativeWindowControls(): Child {
  const macos = signal(false);

  let active = true;
  onCleanup(() => {
    active = false;
  });
  void nativeEnvironment()
    .then((environment) => {
      if (
        active &&
        environment?.platform === "macos" &&
        environment.capabilities.includes("windowV1")
      )
        macos.set(true);
    })
    .catch(reportWindowError);

  return (
    <Show when={macos}>
      <div class="pointer-events-none fixed inset-x-0 top-0 z-[100] h-10" data-platform="macos">
        <div
          class="native-window-drag-strip pointer-events-auto absolute top-0 right-2.5 left-[78px] h-3"
          data-tauri-drag-region="true"
          aria-hidden="true"
        />
      </div>
    </Show>
  );
}

function reportWindowError(reason: unknown) {
  window.dispatchEvent(
    new CustomEvent("stoa-native-error", {
      detail: { message: reason instanceof Error ? reason.message : "Window command failed" },
    }),
  );
}
