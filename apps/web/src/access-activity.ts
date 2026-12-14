import { api } from "./api";

/** How often, at most, ordinary use tells the Server that the person is using this device. */
export const ACCESS_ACTIVITY_INTERVAL_MS = 3 * 60_000;
/** Input only a person makes. An open window that nobody touches stays silent and lapses. */
export const HUMAN_INPUT = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

let reporting = false;
let lastHumanInput = Number.NEGATIVE_INFINITY;
/** A foreground window can stay focused while the person is away. */
export function noteUserInput() {
  lastHumanInput = performance.now();
}

export function clearUserInput() {
  lastHumanInput = Number.NEGATIVE_INFINITY;
}

export function recentlyUsedWindow() {
  return performance.now() - lastHumanInput < 30_000;
}
let lastReport = Number.NEGATIVE_INFINITY;

function report(paneId?: string) {
  lastReport = performance.now();
  return api.accessActivity(paneId ? { paneId } : {}).catch(() => undefined);
}

function onWindowInput(event: Event) {
  if (event.isTrusted) noteUserInput();
}

function used(event: Event) {
  if (event.isTrusted) noteUserInput();
  if (performance.now() - lastReport >= ACCESS_ACTIVITY_INTERVAL_MS) report();
}

function leftWindow() {
  // Returning to a window later must not inherit input from before leaving it.
  clearUserInput();
}

function visibilityChanged() {
  if (document.hidden) clearUserInput();
}

/** Tracks trusted user input and clears it on window blur/hide without calling the Server API. */
export function startWindowInputTracking() {
  for (const type of HUMAN_INPUT)
    window.addEventListener(type, onWindowInput, { capture: true, passive: true });
  window.addEventListener("blur", leftWindow);
  document.addEventListener("visibilitychange", visibilityChanged);
  return () => {
    clearUserInput();
    for (const type of HUMAN_INPUT)
      window.removeEventListener(type, onWindowInput, { capture: true });
    window.removeEventListener("blur", leftWindow);
    document.removeEventListener("visibilitychange", visibilityChanged);
  };
}

/**
 * Keeps a devices-mode Server's registration of this device alive while the person uses it.
 * Devices nobody uses lapse after two hours (temporary) or fourteen days, so only real input
 * counts, not the page opening, reconnecting or reloading by itself.
 */
export function startAccessActivity() {
  reporting = true;
  for (const type of HUMAN_INPUT)
    window.addEventListener(type, used, { capture: true, passive: true });
  window.addEventListener("blur", leftWindow);
  document.addEventListener("visibilitychange", visibilityChanged);
  return () => {
    reporting = false;
    clearUserInput();
    for (const type of HUMAN_INPUT) window.removeEventListener(type, used, { capture: true });
    window.removeEventListener("blur", leftWindow);
    document.removeEventListener("visibilitychange", visibilityChanged);
  };
}

/** The person asked an Agent Pane for work, so its notifications go to their devices. */
export function reportAgentRequest(paneId: string) {
  if (reporting) return report(paneId);
}
