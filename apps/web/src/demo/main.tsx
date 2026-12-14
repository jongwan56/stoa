/**
 * The static demo's entry (`vite.demo.config.ts`): the real shell and Panes over the demo's
 * fixtures, with no Server, Host or account. The production entry (`src/main.tsx`) never imports
 * this directory.
 */
import { mount } from "@stoa/view";
import { WorkspaceShell } from "../App";
import { AppRenderError, RenderErrorBoundary } from "../components/render-error-boundary";
import { installDesktopInteractionPolicy } from "../desktop-interactions";
import { markDocumentLanguage } from "../i18n/text";
import { publishAgentTitle } from "../pane-titles";
import { installTextInputPolicy } from "../text-input-policy";
import { installHardwareKeyboardState } from "../touch-input";
import { WEB_BUILD } from "../versions";
import { installVirtualKeyboardState } from "../virtual-keyboard";
import { PaneSourcesContext } from "../workspace-shell/pane-sources";
import { AGENTS, DEMO_HOST, demoSnapshot } from "./demo-data";
import { installDemoNetwork } from "./demo-network";
import { demoMutationServer } from "./demo-server";
import { demoPaneSources } from "./demo-sources";
import "../styles.css";

markDocumentLanguage();
installDemoNetwork();
void installDesktopInteractionPolicy();
installTextInputPolicy();
installVirtualKeyboardState();
installHardwareKeyboardState();
// The rail names Agent Panes whose Tab has not been shown yet, as the Host's titles do.
for (const [paneId, agent] of Object.entries(AGENTS)) {
  const title = agent.conversation().title;
  if (title) publishAgentTitle(paneId, title);
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");
// The demo takes the place of the boot skeleton the page paints until it loads.
root.replaceChildren();
mount(
  <RenderErrorBoundary scope="app" fallback={(error) => <AppRenderError error={error} />}>
    <PaneSourcesContext.Provider value={demoPaneSources()}>
      <WorkspaceShell
        auth={{
          authenticated: true,
          device: {
            id: "00000000-0000-7000-8000-000000000100",
            name: "Demo",
            notifyAll: false,
            agentNotificationDefault: { mode: "all", revision: 0 },
            kind: "device",
            createdAt: new Date().toISOString(),
            lastActiveAt: new Date().toISOString(),
            current: true,
            own: true,
          },
        }}
        initialSnapshot={demoSnapshot()}
        initialVersions={{
          server: WEB_BUILD,
          web: WEB_BUILD,
          latestDaemon: null,
          daemons: {
            [DEMO_HOST]: {
              version: WEB_BUILD.version,
              update: "current",
              maintenance: null,
              activity: { activeAgents: 2, terminals: 3 },
              hosts: [],
            },
          },
        }}
        mutationServer={demoMutationServer}
        onAuthChanged={() => {}}
        connect={false}
        previewPanes
      />
    </PaneSourcesContext.Provider>
  </RenderErrorBoundary>,
  root,
);
