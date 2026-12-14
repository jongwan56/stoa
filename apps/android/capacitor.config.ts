import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CapacitorConfig } from "@capacitor/cli";

// The distribution config (distribution/README.md): distribution/official.json, or the file in
// distribution/ that STOA_DISTRIBUTION names relative to the repository root. The Gradle build
// reads the same file.
const root = fileURLToPath(new URL("../..", import.meta.url));
const chosen = process.env.STOA_DISTRIBUTION?.trim() || "distribution/official.json";
if (!/^distribution\/[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(chosen)) {
  throw new Error(
    `STOA_DISTRIBUTION ${JSON.stringify(chosen)} must name a .json file directly in distribution/, such as distribution/mine.json`,
  );
}
const distribution = JSON.parse(readFileSync(resolve(root, chosen), "utf8")) as { appId: string };

const config: CapacitorConfig = {
  appId: distribution.appId,
  appName: "Stoa",
  webDir: "../web/dist",
  // MainActivity sets `server.url` to the Server the person chose, or opens the bundled launcher.
  server: {
    cleartext: false,
    androidScheme: "https",
    // When the hosted app cannot load, show the app's own connection-error screen from the bundled
    // Web build instead of the WebView's error page; it returns to the app once the Server answers.
    errorPath: "native-offline.html",
  },
  plugins: {
    App: {
      disableBackButtonHandler: true,
    },
  },
};

export default config;
