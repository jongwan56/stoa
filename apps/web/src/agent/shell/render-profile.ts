/**
 * Whether the page measures how the conversation draws (`?renderProfile=1`, or
 * `__STOA_RENDER_PROFILE_ENABLED__`), so drawing code can keep what the measurement reads.
 */
declare global {
  var __STOA_RENDER_PROFILE_ENABLED__: boolean | undefined;
}

let locationSearch: string | undefined;
let capture: boolean | undefined;

export function isRenderProfileEnabled() {
  if (globalThis.__STOA_RENDER_PROFILE_ENABLED__ === true) return true;
  const search = globalThis.location?.search ?? "";
  if (locationSearch !== search) {
    locationSearch = search;
    capture = new URLSearchParams(search).get("renderProfile") === "1";
  }
  return capture === true;
}
