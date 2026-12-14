/** A device ID survives a change of person. Pin this page's local drafts and
 * attachment store to the person it opened for, including a suspended tab's
 * delayed writes after the other tab has cleared browser storage. Joining another
 * person records a new owner; a browser still on its first person has none and
 * keeps its stores under their plain names. */
export const DRAFT_OWNER = "stoa.draftOwner";
function owner() {
  try {
    return globalThis.localStorage?.getItem(DRAFT_OWNER);
  } catch {
    return undefined;
  }
}
const openedFor = owner();
export function draftStoreName(name: string) {
  return openedFor ? `${name}.${openedFor}` : name;
}
export function currentDraftOwner() {
  return openedFor === owner();
}
