/**
 * Writing shortcuts for the reader: `⌘⇧K` on a Mac, `Ctrl+Shift+K` elsewhere. A shortcut is a list
 * of key names; the modifiers are `ctrl`, `alt`, `shift`, `meta` and `mod`, which is ⌘ on a Mac and
 * Ctrl elsewhere.
 */

/** A key of a shortcut: a modifier name or the key itself (`k`, `Enter`, `Up`). */
export type KeyName = string;

/** The modifiers in the order a Mac writes them, with their Mac symbol and their name elsewhere. */
const modifiers = new Map([
  ["ctrl", { mac: "⌃", other: "Ctrl" }],
  ["alt", { mac: "⌥", other: "Alt" }],
  ["shift", { mac: "⇧", other: "Shift" }],
  ["mod", { mac: "⌘", other: "Ctrl" }],
  ["meta", { mac: "⌘", other: "Win" }],
]);

const symbols = new Map([
  ["Backspace", "⌫"],
  ["Enter", "⏎"],
  ["Space", "␣"],
  ["Left", "←"],
  ["Right", "→"],
  ["Up", "↑"],
  ["Down", "↓"],
]);

/** A key that is not a modifier, as written: its symbol, a letter in capitals, or its name. */
function written(key: KeyName): string {
  return symbols.get(key) ?? (key.length === 1 ? key.toUpperCase() : key);
}

/** Shortcut `keys` as written on a Mac (`mac`) or elsewhere. */
export function writeKeys(keys: readonly KeyName[], mac: boolean): string {
  if (!mac) {
    const names = keys.map((key) => modifiers.get(key)?.other ?? written(key));
    return names.filter((name) => name !== "").join("+");
  }
  const held = [...modifiers].filter(([name]) => keys.includes(name)).map(([, { mac }]) => mac);
  const pressed = keys.filter((key) => !modifiers.has(key)).map(written);
  return [...held, ...pressed].join("");
}

/** Whether the Pane runs on an Apple system, where shortcuts use ⌘. */
export function onMac(): boolean {
  if (typeof navigator === "undefined") return false;
  const agent = navigator.userAgent ?? "";
  const platform = navigator.platform ?? "";
  return /Macintosh|Mac OS|iPhone|iPad|iPod/i.test(agent) || /Mac|iPhone|iPad|iPod/i.test(platform);
}
