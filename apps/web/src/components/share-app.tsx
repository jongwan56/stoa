import { type Child, Portal, signal, untrack } from "@stoa/view";
import type { ShareRoute } from "../share-route";
import { SharedAgent, sameSharedSurface } from "./share-agent";
import { ShareApp as SharePage, type ShareSurface } from "./share-page";

/**
 * A share link's pages. The page gives the place the shared conversation goes and what it shows;
 * the Agent Pane is drawn there, and drawn again only when what it shows changes.
 */
export function ShareApp(props: { initialRoute: ShareRoute }): Child {
  const surface = signal<ShareSurface | null>(null, { equals: sameSharedSurface });
  return (
    <>
      <SharePage initialRoute={props.initialRoute} surface={(next) => surface.set(next)} />
      {() => {
        const current = surface();
        return current
          ? untrack(() => (
              <Portal mount={current.element}>
                <SharedAgent surface={current} />
              </Portal>
            ))
          : null;
      }}
    </>
  );
}
