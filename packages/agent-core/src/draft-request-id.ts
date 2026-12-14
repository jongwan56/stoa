function sortedObject(_field: string, entry: unknown): unknown {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const fields = Object.entries(entry);
  fields.sort(([first], [second]) => first.localeCompare(second));
  return Object.fromEntries(fields);
}

function fingerprint(source: string) {
  // Preserve the cyrb53 digest used by pending native creation requests.
  let left = 0xdeadbeef;
  let right = 0x41c6ce57;
  for (let offset = 0; offset < source.length; offset += 1) {
    const unit = source.charCodeAt(offset);
    left = Math.imul(unit ^ left, 2_654_435_761);
    right = Math.imul(unit ^ right, 1_597_334_677);
  }
  const avalanche = (primary: number, secondary: number) =>
    Math.imul(primary ^ (primary >>> 16), 2_246_822_507) ^
    Math.imul(secondary ^ (secondary >>> 13), 3_266_489_909);
  left = avalanche(left, right);
  right = avalanche(right, left);
  return ((right & 0x1fffff) * 0x100000000 + (left >>> 0)).toString(36);
}

export function draftCreationKey(draftId: string, request: object): string {
  return `${draftId}:${fingerprint(JSON.stringify(request, sortedObject))}`;
}
