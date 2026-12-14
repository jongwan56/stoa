import { mount } from "@stoa/view";
import { App } from "./App";
import { AndroidDownloadStatus } from "./components/android-download-status";
import { NativeWindowControls } from "./components/native-window-controls";
import { AppRenderError, RenderErrorBoundary } from "./components/render-error-boundary";
import { installDesktopInteractionPolicy } from "./desktop-interactions";
import { markDocumentLanguage } from "./i18n/text";
import { installNativeLifecycle, nativeEnvironment } from "./native-bridge";
import { installAndroidPushActions } from "./native-push";
import { shareRoute } from "./share-route";
import { installClientTelemetry, setTelemetryPlatform } from "./telemetry";
import { installTextInputPolicy } from "./text-input-policy";
import { installHardwareKeyboardState } from "./touch-input";
import { installVirtualKeyboardState } from "./virtual-keyboard";
import { watchMissingCode } from "./web-update";
import "./styles.css";

if (new URLSearchParams(location.search).get("stoa-native-catalog") === "1") {
  void import("./native-daemon-catalog").then(({ sendCatalog }) => sendCatalog());
} else {
  startApp();
}

function startApp() {
  markDocumentLanguage();
  watchMissingCode();
  // A share link's guest has no device, and the Server relays telemetry only from devices.
  if (!shareRoute()) installClientTelemetry();
  void installDesktopInteractionPolicy();
  installTextInputPolicy();
  installVirtualKeyboardState();
  installHardwareKeyboardState();

  void nativeEnvironment()
    .then(async (environment) => {
      setTelemetryPlatform(environment?.platform ?? "web");
      await installNativeLifecycle();
      await installAndroidPushActions();
    })
    .catch((reason: unknown) => {
      window.dispatchEvent(
        new CustomEvent("stoa-native-error", {
          detail: {
            message: reason instanceof Error ? reason.message : "Native bridge unavailable",
          },
        }),
      );
    });

  const root = document.getElementById("root");
  if (!root) throw new Error("Missing #root element");
  // The app takes the place of the boot skeleton the page paints until it loads.
  root.replaceChildren();
  mount(
    <>
      <NativeWindowControls />
      <AndroidDownloadStatus
        fixture={
          import.meta.env.DEV && new URLSearchParams(location.search).has("downloadFixtures")
        }
      />
      {/* Panes catch their own failures; this keeps anything else from blanking the window. */}
      <RenderErrorBoundary scope="app" fallback={(error) => <AppRenderError error={error} />}>
        <App />
      </RenderErrorBoundary>
    </>,
    root,
  );
}
