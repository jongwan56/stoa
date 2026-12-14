const mib = 1024 * 1024;
export const EDITABLE_SOURCE_BYTES = mib;
export const HIGHLIGHTED_SOURCE_BYTES = 10 * mib;
export const READONLY_SOURCE_BYTES = 50 * mib;

export type ReadonlySourcePresentation = "highlighted" | "plain";

export function selectFileTextMode(
  bytes: number,
): ReadonlySourcePresentation | "editable" | "unsupported" {
  if (bytes <= EDITABLE_SOURCE_BYTES) return "editable";
  if (bytes <= HIGHLIGHTED_SOURCE_BYTES) return "highlighted";
  if (bytes <= READONLY_SOURCE_BYTES) return "plain";
  return "unsupported";
}
