/**
 * Starts the Pane's agent process before a prompt, as its user starts writing one (the Host's
 * patch 0050). The Pane root provides it to the Composer's view.
 */
import { createContext } from "@stoa/view";

export const PrepareAgent = createContext<(() => void) | null>(null, "prepare-agent");
