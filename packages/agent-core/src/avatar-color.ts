const fills = [
  ["violet", "#7a6aa8"],
  ["sky", "#3d7ea6"],
  ["emerald", "#388068"],
  ["orange", "#a4673a"],
  ["pink", "#b05c80"],
  ["indigo", "#6a70b8"],
  ["teal", "#368080"],
  ["red", "#b06260"],
  ["amber", "#8f7838"],
  ["blue", "#5179b0"],
] as const;
type Name = (typeof fills)[number][0];
const colors = new Map(fills);

export function identityColor(name: Name): string {
  return colors.get(name) ?? fills[0][1];
}

export function deriveIdentityColorName(id: string): Name {
  let value = 0;
  for (const symbol of id) {
    value = (Math.imul(value, 31) + symbol.charCodeAt(0)) >>> 0;
  }
  return (fills[value % fills.length] ?? fills[0])[0];
}
